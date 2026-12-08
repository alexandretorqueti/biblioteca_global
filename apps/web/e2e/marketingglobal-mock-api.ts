/**
 * Mock backend do Marketing Global para testes Playwright (macro #11, st4 —
 * revisão responsiva/pt-BR das 11 telas).
 *
 * Todo o tráfego HTTP da UI passa por `bundle.http.request` → `fetch` em
 * `/api/...` (apps/web/src/api/client.ts). Este módulo implementa um backend
 * em memória com os MESMOS contratos Vigentes:
 * - auth: POST /auth/refresh, POST /auth/select-project (RefreshResponse /
 *   SelectProjectResponse de packages/shared/src/auth.ts);
 * - CRUD genérico: GET/POST/PUT/DELETE /:slug/:resource com PaginatedResult
 *   { items, total, page, pageSize };
 * - endpoints dedicados usados pelas telas custom: /aprovacao/*, /agenda/*,
 *   /analytics/resumo, /geracao/*, /fluxo/peca/transicao, /contas/:id/*.
 *
 * Não há servidor real: o Playwright intercepta o glob de `/api/` (qualquer
 * rota sob o prefixo) com `page.route(...)` e despacha aqui. Estado é por
 * teste (criarMockDb()).
 */

export type Linha = Record<string, unknown>

export interface MockDb {
  [recurso: string]: Linha[]
}

export interface RotaRespondida {
  status: number
  body: unknown
}

/** Usuário/sessão mock — admin do projeto marketingglobal. */
export const USUARIO_MOCK = {
  id: 1,
  nome: "Alexandre",
  username: "alexandre",
  email: "alexandre@global.test",
  telefone: null,
  cpf: null,
}

export const PROJETO_MOCK = {
  id: 11,
  nome: "Marketing Global",
  slug: "marketingglobal",
  perfil: "admin" as const,
}

const AGORA = "2026-12-06T18:00:00.000Z"

function tituloLongo(i: number): string {
  return i % 3 === 0
    ? `Brief ${String(i)} — como operar atendimento virtual 24/7 sem equipe própria e reduzir custo por contato`
    : `Brief ${String(i)} — 5 erros que queimam orçamento em campanhas faceless`
}

/** Base de dados em memória — uma linha de fixtures por resource. */
export function criarMockDb(): MockDb {
  return {
    campanhas: [
      { id: 1, nome: "Lançamento Atendente Virtual", utmCampaign: "lancamento_av", ativo: true, criadoEm: AGORA },
      { id: 2, nome: "Funil Orgânico IA", utmCampaign: "funil_organico_ia", ativo: true, criadoEm: AGORA },
      { id: 3, nome: "Prova Social Clientes", utmCampaign: "prova_social", ativo: false, criadoEm: AGORA },
    ],
    series: [
      { id: 1, nome: "Série Erros de Orçamento", tema: "orçamento", formato: "short", ativa: true, criadoEm: AGORA },
      { id: 2, nome: "Bastidores da Esteira", tema: "produção", formato: "video_60s", ativa: false, criadoEm: AGORA },
    ],
    canais: [
      { id: 1, tipo: "youtube", nome: "Global — YouTube", janelaPadrao: "19:00", criadoEm: AGORA },
      { id: 2, tipo: "instagram", nome: "Global — Instagram", janelaPadrao: "18:30", criadoEm: AGORA },
      { id: 3, tipo: "tiktok", nome: "Global — TikTok", janelaPadrao: "20:00", criadoEm: AGORA },
      { id: 4, tipo: "linkedin", nome: "Global — LinkedIn", janelaPadrao: null, criadoEm: AGORA },
    ],
    agentes_config: [
      { id: 1, nome: "Roteirista", agenteId: "roteirista-global", modeloDefaultId: null, ativo: true, criadoEm: AGORA },
      { id: 2, nome: "Designer", agenteId: "designer-global", modeloDefaultId: null, ativo: true, criadoEm: AGORA },
      { id: 3, nome: "Renderizador", agenteId: "render-global", modeloDefaultId: null, ativo: false, criadoEm: AGORA },
    ],
    provedores_modelos: [
      { id: 1, nome: "GPT-Image", tipo: "image", endpoint: "https://api.openai.com/v1", ativo: true, custoUnitarioCentavos: 40, unidadeCusto: "imagem", chaveRef: "vault://openai", criadoEm: AGORA },
      { id: 2, nome: "TTS pt-BR", tipo: "tts", endpoint: "https://api.openai.com/v1", ativo: true, custoUnitarioCentavos: 15, unidadeCusto: "mil caracteres", chaveRef: "vault://openai", criadoEm: AGORA },
      { id: 3, nome: "Sora", tipo: "video", endpoint: "https://api.openai.com/v1", ativo: true, custoUnitarioCentavos: 800, unidadeCusto: "segundo", chaveRef: "vault://openai", criadoEm: AGORA },
      { id: 4, nome: "Ollama local", tipo: "llm", endpoint: "http://ollama:11434", ativo: true, custoUnitarioCentavos: 0, unidadeCusto: "token", chaveRef: null, criadoEm: AGORA },
    ],
    configuracoes: [
      { id: 1, chave: "orcamento_semanal_centavos", valor: "50000", descricao: "Teto semanal de geração (alerta 80%, bloqueio 100%)", atualizadoEm: AGORA },
      { id: 2, chave: "voz_tts_padrao", valor: "brazilian-pt_BR-jessica", descricao: "Voz pt-BR padrão do TTS — nunca a voz do fundador", atualizadoEm: AGORA },
      { id: 3, chave: "termos_bloqueados", valor: "rosto do fundador, voz do fundador", descricao: "Termos bloqueados pela regra faceless", atualizadoEm: AGORA },
      { id: 4, chave: "brand_kit_hex", valor: "#0F766E,#1E3A8A", descricao: "Paleta oficial das peças (gradiente teal→azul)", atualizadoEm: AGORA },
    ],
    orcamentos: [
      { id: 1, semanaIso: "2026-W49", limiteCentavos: 50000, gastoCentavos: 23400, origem: "configuracoes", criadoEm: AGORA },
      { id: 2, semanaIso: "2026-W48", limiteCentavos: 50000, gastoCentavos: 47100, origem: "configuracoes", criadoEm: AGORA },
    ],
    audit_log: [
      { id: 1, entidade: "peca", entidadeId: 101, acao: "aprovada", usuario: "alexandre", detalhe: "Lote UC-03 — 4 peças", criadoEm: AGORA },
      { id: 2, entidade: "peca", entidadeId: 105, acao: "recusada", usuario: "alexandre", detalhe: "Narração fora do sincronismo", criadoEm: AGORA },
      { id: 3, entidade: "publicacao", entidadeId: 201, acao: "agendada", usuario: "motor", detalhe: "Janela 19:00 YouTube", criadoEm: AGORA },
    ],
    briefs: [
      { id: 5, titulo: tituloLongo(5), tema: "atendimento virtual", objetivo: "atrair", formato: "video_60s", campanhaId: 1, canalId: 1, prazo: "2026-12-12", agenteId: 1, modeloOverrides: null, status: "em_producao", observacoes: "Mostrar a demo real do produto (Manual §3b).", criadoPor: "alexandre", criadoEm: AGORA },
      { id: 6, titulo: tituloLongo(6), tema: "orçamento de mídia", objetivo: "educar", formato: "short", campanhaId: 2, canalId: 2, prazo: "2026-12-10", agenteId: 2, modeloOverrides: null, status: "aprovado_geracao", observacoes: "Ritmo seco, 30s.", criadoPor: "alexandre", criadoEm: AGORA },
      { id: 7, titulo: tituloLongo(7), tema: "prova social", objetivo: "provar", formato: "carrossel", campanhaId: 3, canalId: 4, prazo: "2026-12-15", agenteId: 1, modeloOverrides: null, status: "rascunho", observacoes: null, criadoPor: "motor", criadoEm: AGORA },
      { id: 8, titulo: "Por que seu funil vaza contatos (e ninguém percebe)", tema: "funil", objetivo: "atrair", formato: "video_30s", campanhaId: 2, canalId: 1, prazo: "2026-12-09", agenteId: 1, modeloOverrides: null, status: "concluido", observacoes: null, criadoPor: "alexandre", criadoEm: AGORA },
      { id: 9, titulo: "Case: 3 clientes em 14 dias com esteira faceless", tema: "bastidores", objetivo: "vender", formato: "video_60s", campanhaId: 1, canalId: 1, prazo: "2026-12-18", agenteId: 3, modeloOverrides: null, status: "cancelado", observacoes: null, criadoPor: "alexandre", criadoEm: AGORA },
    ],
    pecas: [
      { id: 101, briefId: 5, rev: 1, formato: "arte", status: "pronta", thumbnailUrl: "https://cdn.global/t101.png", artefinalUrl: "https://cdn.global/a101.png", duracaoSegundos: null, canalId: 1, autoPublishAllowed: false, criadoEm: AGORA },
      { id: 102, briefId: 5, rev: 2, formato: "video_60s", status: "pronta", thumbnailUrl: null, artefinalUrl: null, duracaoSegundos: 61, canalId: 1, autoPublishAllowed: null, criadoEm: AGORA },
      { id: 103, briefId: 6, rev: 1, formato: "short", status: "pronta", thumbnailUrl: null, artefinalUrl: null, duracaoSegundos: 34, canalId: 2, autoPublishAllowed: false, criadoEm: AGORA },
      { id: 104, briefId: 6, rev: 3, formato: "carrossel", status: "pronta", thumbnailUrl: null, artefinalUrl: null, duracaoSegundos: null, canalId: 4, autoPublishAllowed: false, criadoEm: AGORA },
      { id: 105, briefId: 5, rev: 1, formato: "video_30s", status: "em_revisao", thumbnailUrl: null, artefinalUrl: null, duracaoSegundos: 31, canalId: 1, autoPublishAllowed: false, criadoEm: AGORA },
      { id: 106, briefId: 6, rev: 1, formato: "arte", status: "em_revisao", thumbnailUrl: null, artefinalUrl: null, duracaoSegundos: null, canalId: 2, autoPublishAllowed: null, criadoEm: AGORA },
      { id: 107, briefId: 7, rev: 2, formato: "short", status: "em_revisao", thumbnailUrl: null, artefinalUrl: null, duracaoSegundos: 29, canalId: 3, autoPublishAllowed: true, criadoEm: AGORA },
      { id: 108, briefId: 8, rev: 1, formato: "video_30s", status: "aprovada", thumbnailUrl: null, artefinalUrl: null, duracaoSegundos: 30, canalId: 1, autoPublishAllowed: false, criadoEm: AGORA },
      { id: 109, briefId: 8, rev: 1, formato: "video_60s", status: "agendada", thumbnailUrl: null, artefinalUrl: null, duracaoSegundos: 59, canalId: 1, autoPublishAllowed: false, criadoEm: AGORA },
      { id: 110, briefId: 5, rev: 1, formato: "video_60s", status: "gerando", thumbnailUrl: null, artefinalUrl: null, duracaoSegundos: null, canalId: 1, autoPublishAllowed: false, criadoEm: AGORA },
      { id: 111, briefId: 6, rev: 1, formato: "arte", status: "fila", thumbnailUrl: null, artefinalUrl: null, duracaoSegundos: null, canalId: 2, autoPublishAllowed: false, criadoEm: AGORA },
      { id: 112, briefId: 7, rev: 1, formato: "carrossel", status: "falho", thumbnailUrl: null, artefinalUrl: null, duracaoSegundos: null, canalId: 4, autoPublishAllowed: false, criadoEm: AGORA },
    ],
    jobs: [
      { id: 201, briefId: 5, rev: 2, tipo: "roteiro", modelo: "ollama/qwen", status: "pronto", custoEstimadoCentavos: 2, custoRealCentavos: 1, duracaoSegundos: 8, criadoEm: AGORA },
      { id: 202, briefId: 5, rev: 2, tipo: "imagem", modelo: "gpt-image", status: "pronto", custoEstimadoCentavos: 40, custoRealCentavos: 44, duracaoSegundos: null, criadoEm: AGORA },
      { id: 203, briefId: 5, rev: 2, tipo: "tts", modelo: "tts-ptbr", status: "pronto", custoEstimadoCentavos: 15, custoRealCentavos: 17, duracaoSegundos: 61, criadoEm: AGORA },
      { id: 204, briefId: 5, rev: 2, tipo: "render", modelo: "sora", status: "gerando", custoEstimadoCentavos: 800, custoRealCentavos: null, duracaoSegundos: null, criadoEm: AGORA },
      { id: 205, briefId: 6, rev: 1, tipo: "montagem", modelo: "ffmpeg", status: "fila", custoEstimadoCentavos: 0, custoRealCentavos: null, duracaoSegundos: null, criadoEm: AGORA },
      { id: 206, briefId: 7, rev: 2, tipo: "roteiro", modelo: "ollama/qwen", status: "falho", custoEstimadoCentavos: 2, custoRealCentavos: null, duracaoSegundos: null, criadoEm: AGORA },
    ],
    comentarios_peca: [
      { id: 301, pecaId: 105, autor: "alexandre", texto: "Narração terminou antes do último slide — sincronismo quebrado (checklist §7).", criadoEm: AGORA },
      { id: 302, pecaId: 107, autor: "alexandre", texto: "Chip de preço ilegível em 375px — aumentar fonte do slide 2.", criadoEm: AGORA },
    ],
    assets: [
      { id: 401, tipo: "imagem", url: "https://cdn.global/asset-401.png", hash: "a1b2c3", tags: ["tutorial", "faceless"], origem: "geracao", jobId: 202, pecaOrigemId: 101, agenteId: 2, tema: "atendimento", campanhaId: 1, assetOrigemId: null, criadoEm: AGORA },
      { id: 402, tipo: "video", url: "https://cdn.global/asset-402.mp4", hash: "d4e5f6", tags: ["b-roll"], origem: "geracao", jobId: 204, pecaOrigemId: 102, agenteId: 3, tema: "orçamento", campanhaId: 2, assetOrigemId: 401, criadoEm: AGORA },
      { id: 403, tipo: "audio", url: "https://cdn.global/asset-403.mp3", hash: "070809", tags: ["naracao", "pt-br"], origem: "tts", jobId: 203, pecaOrigemId: 102, agenteId: null, tema: "atendimento", campanhaId: 1, assetOrigemId: null, criadoEm: AGORA },
      { id: 404, tipo: "roteiro", url: "https://cdn.global/asset-404.md", hash: "101112", tags: ["roteiro"], origem: "roteiro", jobId: 201, pecaOrigemId: null, agenteId: 1, tema: "prova social", campanhaId: 3, assetOrigemId: null, criadoEm: AGORA },
      { id: 405, tipo: "slide_html", url: "https://cdn.global/asset-405.html", hash: "131415", tags: ["slides"], origem: "geracao", jobId: null, pecaOrigemId: 104, agenteId: 2, tema: "funil", campanhaId: 2, assetOrigemId: 401, criadoEm: AGORA },
      { id: 406, tipo: "imagem", url: "https://cdn.global/asset-406.png", hash: "161718", tags: ["thumb"], origem: "upload", jobId: null, pecaOrigemId: null, agenteId: null, tema: "orçamento", campanhaId: null, assetOrigemId: null, criadoEm: AGORA },
    ],
    contas: [
      { id: 501, canalTipo: "youtube", label: "Canal Global (principal)", scopes: "youtube.readonly,youtube.upload", statusCredencial: "conectada", verificadoEm: AGORA, credencialRef: "vault://yt-501", criadoEm: AGORA },
      { id: 502, canalTipo: "instagram", label: "Instagram da Global", scopes: null, statusCredencial: "pendente", verificadoEm: null, credencialRef: null, criadoEm: AGORA },
      { id: 503, canalTipo: "tiktok", label: "TikTok (teste de janela noturna com título longo para validar truncamento em mobile 375px)", scopes: "user.info.basic", statusCredencial: "expirada", verificadoEm: AGORA, credencialRef: "vault://tt-503", criadoEm: AGORA },
    ],
    publicacoes: [
      { id: 601, pecaId: 109, canalId: 1, agendadoPara: "2026-12-07T22:00:00.000Z", status: "agendada", urlPublicada: null, shortlink: "g.gl/abc123", criadoEm: AGORA },
      { id: 602, pecaId: 108, canalId: 1, agendadoPara: "2026-12-05T22:00:00.000Z", status: "publicada", urlPublicada: "https://youtube.com/watch?v=mock1", shortlink: "g.gl/zxy9", criadoEm: AGORA },
      { id: 603, pecaId: 101, canalId: 2, agendadoPara: "2026-12-08T21:30:00.000Z", status: "manual_pendente", urlPublicada: null, shortlink: "g.gl/kk42", criadoEm: AGORA },
      { id: 604, pecaId: 102, canalId: 3, agendadoPara: "2026-12-06T23:00:00.000Z", status: "falha_publish", urlPublicada: null, shortlink: "g.gl/pp77", criadoEm: AGORA },
    ],
  }
}

// ============================================================================
// Despachante — method + pathname (+ query) → resposta
// ============================================================================

function paginado(linhas: Linha[], url: URL): RotaRespondida {
  const page = Number(url.searchParams.get("page") ?? "1") || 1
  const pageSize = Number(url.searchParams.get("pageSize") ?? "20") || 20
  let filtrado = [...linhas]
  // filtros de igualdade por query (status=, pecaId=, briefId=, canalId=...)
  for (const [chave, valor] of url.searchParams.entries()) {
    if (["page", "pageSize", "search", "orderBy"].includes(chave)) continue
    filtrado = filtrado.filter((l) => String(l[chave] ?? "") === valor)
  }
  const search = url.searchParams.get("search")
  if (search) {
    const s = search.toLowerCase()
    filtrado = filtrado.filter((l) =>
      Object.values(l).some((v) => typeof v === "string" && v.toLowerCase().includes(s)),
    )
  }
  return {
    status: 200,
    body: { items: filtrado, total: filtrado.length, page, pageSize },
  }
}

function proximoId(linhas: Linha[]): number {
  return linhas.reduce((max, l) => Math.max(max, Number(l.id) || 0), 0) + 1
}

/**
 * Roteador do mock. Retorna `null` para rotas não mapeadas (o chamador
 * responde 404 — nunca deixa a requisição vazar para o proxy do Vite).
 */
export function despachar(
  db: MockDb,
  method: string,
  pathname: string,
  url: URL,
  corpo: Record<string, unknown> | undefined,
): RotaRespondida | null {
  // pathname chega SEM o prefixo /api (ex.: /auth/refresh,
  // /marketingglobal/pecas, /aprovacao/aprovar).
  const m = method.toUpperCase()

  // ---- auth ---------------------------------------------------------------
  if (pathname === "/auth/login" || pathname === "/auth/refresh") {
    return {
      status: 200,
      body: { refreshToken: "mock-refresh", usuario: USUARIO_MOCK, projetos: [PROJETO_MOCK] },
    }
  }
  if (pathname === "/auth/select-project") {
    return { status: 200, body: { accessToken: "mock-access", projeto: PROJETO_MOCK } }
  }
  if (pathname === "/auth/logout") {
    return { status: 200, body: { ok: true } }
  }

  // ---- CRUD genérico do escopo -------------------------------------------
  const CRUD = /^\/marketingglobal\/([a-z_]+)(?:\/([^/]+))?$/
  const alvos = pathname.match(CRUD)
  if (alvos) {
    const recurso = alvos[1]
    const segmento = alvos[2]
    if (recurso === "assets" && segmento === "busca") {
      const linhas = db.assets ?? []
      const busca = (url.searchParams.get("search") ?? "").toLowerCase()
      const itens = busca
        ? linhas.filter((a) => Object.values(a).some((v) => typeof v === "string" && v.toLowerCase().includes(busca)))
        : linhas
      return { status: 200, body: { itens, total: itens.length, page: 1, pageSize: itens.length || 1 } }
    }
    if (recurso === "assets" && segmento && m === "GET" && url.pathname.includes("/cadeia")) {
      return { status: 200, body: { itens: [{ id: 401, tipo: "imagem", url: "https://cdn.global/asset-401.png", rev: null }], total: 1, ciclo: false, truncada: false, teto: 10 } }
    }
    if (recurso === "assets" && segmento && m === "POST" && /referenciar$/.test(segmento)) {
      return {
        status: 200,
        body: { assetId: Number(segmento.replace("/referenciar", "")), url: "https://cdn.global/asset-401.png", tipo: "imagem", tema: "atendimento", tags: ["tutorial"], campanhaId: 1, jobId: 202, promptFinal: "slide inicial teal, tipografia grande", briefId: 5, referencia: { assetId: Number(segmento.replace("/referenciar", "")), em: "capa" } },
      }
    }
    if (recurso === "assets" && segmento && m === "POST" && /remixar$/.test(segmento)) {
      const origem = Number(segmento.replace("/remixar", ""))
      const novo: Linha = { id: proximoId(db.assets), tipo: "imagem", url: "https://cdn.global/asset-remix.png", hash: "ffee00", tags: ["remix"], origem: "remix", jobId: null, pecaOrigemId: null, agenteId: null, tema: "orçamento", campanhaId: null, assetOrigemId: origem, criadoEm: AGORA }
      db.assets.push(novo)
      return { status: 201, body: novo }
    }
    const linhas = db[recurso]
    if (!linhas) {
      // resource sem fixture: tabela vazia (nunca estoura a UI)
      if (m === "GET" && !segmento) return { status: 200, body: { items: [], total: 0, page: 1, pageSize: 20 } }
      return { status: 200, body: { ok: true } }
    }
    if (m === "GET" && !segmento) return paginado(linhas, url)
    if (m === "GET" && segmento) {
      const achado = linhas.find((l) => String(l.id) === segmento)
      return achado ? { status: 200, body: achado } : { status: 404, body: { message: "não encontrado" } }
    }
    if (m === "POST" && !segmento) {
      const nova: Linha = { ...(corpo ?? {}), id: proximoId(linhas), criadoEm: AGORA }
      linhas.push(nova)
      return { status: 201, body: nova }
    }
    if (m === "PUT" && segmento) {
      const alvo = linhas.find((l) => String(l.id) === segmento)
      if (!alvo) return { status: 404, body: { message: "não encontrado" } }
      Object.assign(alvo, corpo ?? {})
      return { status: 200, body: alvo }
    }
    if (m === "DELETE" && segmento) {
      const idx = linhas.findIndex((l) => String(l.id) === segmento)
      if (idx >= 0) linhas.splice(idx, 1)
      return { status: 200, body: { ok: true } }
    }
  }

  // ---- /aprovacao/* ---------------------------------------------------------
  if (pathname === "/aprovacao/aprovar" && m === "POST") {
    const ids = (corpo?.pecasIds as number[] | undefined) ?? []
    let aprovadas = 0
    for (const id of ids) {
      const peca = db.pecas.find((p) => Number(p.id) === Number(id))
      if (peca && (peca.status === "pronta" || peca.status === "em_revisao")) {
        peca.status = "aprovada"
        aprovadas += 1
      }
    }
    return { status: 200, body: { aprovadas, pecaIds: ids.map(Number) } }
  }
  if (pathname === "/aprovacao/recusar" && m === "POST") {
    const pecaId = Number(corpo?.pecaId)
    const original = db.pecas.find((p) => Number(p.id) === pecaId)
    if (!original) return { status: 404, body: { message: "peça não encontrada" } }
    const novaRev = Number(original.rev ?? 1) + 1
    original.status = "cancelado"
    const derivada: Linha = { ...original, id: proximoId(db.pecas), rev: novaRev, status: "fila" }
    db.pecas.push(derivada)
    const job: Linha = { id: proximoId(db.jobs), briefId: original.briefId, rev: novaRev, tipo: "roteiro", modelo: "ollama/qwen", status: "fila", custoEstimadoCentavos: 2, custoRealCentavos: null }
    db.jobs.push(job)
    return { status: 200, body: { pecaOriginalId: pecaId, pecaDerivadaId: derivada.id, revAnterior: original.rev, novaRev, jobId: job.id } }
  }
  if (pathname === "/aprovacao/auto-publish" && m === "POST") {
    const pecaId = Number(corpo?.pecaId)
    const ativo = Boolean(corpo?.ativo)
    const peca = db.pecas.find((p) => Number(p.id) === pecaId)
    if (peca) peca.autoPublishAllowed = ativo
    return { status: 200, body: { pecaId, autoPublishAllowed: ativo } }
  }

  // ---- /agenda/* ------------------------------------------------------------
  if (pathname === "/agenda/agendar" && m === "POST") {
    const pecaId = Number(corpo?.pecaId)
    const canalId = Number(corpo?.canalId)
    const nova: Linha = {
      id: proximoId(db.publicacoes),
      pecaId,
      canalId,
      agendadoPara: String(corpo?.agendadoPara ?? AGORA),
      status: "agendada",
      urlPublicada: null,
      shortlink: "g.gl/novo01",
    }
    db.publicacoes.push(nova)
    return { status: 200, body: { publicacaoId: nova.id, pecaId, canalId, agendadoPara: nova.agendadoPara, status: "agendada", shortCode: "novo01" } }
  }
  if (pathname === "/agenda/reagendar" && m === "POST") {
    const pub = db.publicacoes.find((p) => Number(p.id) === Number(corpo?.publicacaoId))
    if (pub) pub.agendadoPara = String(corpo?.agendadoPara ?? pub.agendadoPara)
    return { status: 200, body: { ok: true } }
  }
  if (pathname === "/agenda/marcar-publicado" && m === "POST") {
    const pub = db.publicacoes.find((p) => Number(p.id) === Number(corpo?.publicacaoId))
    if (pub) {
      pub.status = "publicada"
      pub.urlPublicada = String(corpo?.urlPublicada ?? pub.urlPublicada ?? "")
    }
    return { status: 200, body: { ok: true } }
  }
  if (pathname === "/agenda/proxima-janela" && m === "POST") {
    const canalId = Number(corpo?.canalId)
    const aprovadas = db.pecas.filter((p) => p.status === "aprovada")
    const agendadas = aprovadas.map((p) => ({
      publicacaoId: proximoId(db.publicacoes),
      pecaId: Number(p.id),
      canalId,
      agendadoPara: "2026-12-08T22:00:00.000Z",
      status: "agendada" as const,
      shortCode: "janela1",
    }))
    return { status: 200, body: { canalId, agendadoPara: "2026-12-08T22:00:00.000Z", agendadas, ignoradas: [], falhas: [] } }
  }
  if (/^\/agenda\/manualpack\/\d+$/.test(pathname) && m === "POST") {
    return { status: 200, body: { downloadUrl: "/api/agenda/download/mock.zip", nomeArquivo: "manualpack-601.zip", novo: true, rev: 1 } }
  }

  // ---- /analytics e /geracao --------------------------------------------------
  if (pathname === "/analytics/resumo") {
    return { status: 200, body: { pecas: 34, publicacoes: 21, views: 18234, curtidas: 912, comentarios: 57, cliques: 233, contatos: 19 } }
  }
  if (pathname === "/geracao/orcamento") {
    return { status: 200, body: { semanaIso: "2026-W49", limiteCentavos: 50000, gastoCentavos: 23400, previstoCentavos: 31000, percentual: 46.8, estouroPrevisto: false, esgotado: false, semLimite: false, origemLimite: "configuracoes" } }
  }
  if (pathname === "/geracao/status") {
    const briefId = Number(url.searchParams.get("briefId"))
    const brief = db.briefs.find((b) => Number(b.id) === briefId) ?? db.briefs[0]
    const pecasBrief = db.pecas.filter((p) => Number(p.briefId) === Number(brief?.id))
    const jobsBrief = db.jobs.filter((j) => Number(j.briefId) === Number(brief?.id))
    return {
      status: 200,
      body: {
        brief: brief ? { id: brief.id, titulo: brief.titulo, status: brief.status } : null,
        pecas: pecasBrief.map((p) => ({ id: p.id, rev: p.rev, status: p.status })),
        jobs: jobsBrief.map((j) => ({ id: j.id, tipo: j.tipo, status: j.status, rev: j.rev, custoRealCentavos: j.custoRealCentavos })),
        custo: { estimadoCentavos: 857, realCentavos: 62, acumuladoCentavos: 23400 },
      },
    }
  }
  if (pathname === "/geracao/revisao" && m === "POST") {
    return { status: 200, body: { pecaId: Number(corpo?.pecaId ?? 0), rev: 2, jobIds: [proximoId(db.jobs)], custoEstimadoCentavos: 857 } }
  }
  if (pathname === "/fluxo/peca/transicao" && m === "POST") {
    const pecaId = Number(corpo?.pecaId)
    const para = String(corpo?.para ?? corpo?.destino ?? "")
    const peca = db.pecas.find((p) => Number(p.id) === pecaId)
    const de = String(peca?.status ?? "")
    if (peca && para) peca.status = para
    return { status: 200, body: { pecaId, de, para, rev: Number(peca?.rev ?? 1), status: para, custoAcumuladoCentavos: 23400 } }
  }

  // ---- /contas/:id/* ----------------------------------------------------------
  const contaAcao = pathname.match(/^\/contas\/(\d+)\/(youtube\/authorize|conectar|teste-conexao|desconectar)$/)
  if (contaAcao) {
    const contaId = Number(contaAcao[1])
    const acao = contaAcao[2]
    const conta = db.contas.find((c) => Number(c.id) === contaId)
    if (acao === "youtube/authorize") {
      return { status: 200, body: { url: "https://accounts.google.com/o/oauth2/mock" } }
    }
    if (acao === "conectar") {
      if (conta) {
        conta.statusCredencial = "conectada"
        conta.verificadoEm = AGORA
        conta.credencialRef = `vault://yt-${String(contaId)}`
      }
      return { status: 200, body: { conta: { id: contaId, statusCredencial: "conectada", verificadoEm: AGORA, credencialRef: `vault://yt-${String(contaId)}` } } }
    }
    if (acao === "teste-conexao") {
      return { status: 200, body: { status: "ok", verificadoEm: AGORA, motivo: null, canal: { id: "UC-mock", titulo: "Canal Global", avatar: null }, quotaRestante: 9432, aviso: null } }
    }
    if (acao === "desconectar") {
      if (conta) {
        conta.statusCredencial = "desconectada"
        conta.credencialRef = null
        conta.verificadoEm = null
      }
      return { status: 200, body: { conta: { id: contaId, statusCredencial: "desconectada", credencialRef: null, verificadoEm: null } } }
    }
  }

  // ---- fallback silencioso para GETs auxiliares da shell (notificações etc.) --
  if (m === "GET") {
    if (/notificacoes|helpdesk|support/.test(pathname)) {
      return { status: 200, body: { items: [], itens: [], total: 0, unread: 0, naoLidas: 0 } }
    }
  }
  return null
}
