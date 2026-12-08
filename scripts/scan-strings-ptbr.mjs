#!/usr/bin/env node
/**
 * Scanner de strings de UI em pt-BR — macro #11 / subtarefa 4 (st4).
 *
 * Varre as telas e a config do projeto Marketing Global em busca de texto de
 * interface que não seja português brasileiro. Estratégia conservadora:
 *
 * 1. Extrai APENAS texto visível: nós de texto JSX e valores de props de UI
 *    (`label`, `title`, `helperText`, `placeholder`, `descricao`, ...), os
 *    `columnLabels` da config e as mesmas chaves no config.json.
 * 2. Descarta strings técnicas (enums/ids/caminhos/URLs como `falha_publish`,
 *    `/api/...`, `https://...`, `video_60s`) — não são texto de UI.
 * 3. Remove frases consagradas do produto (auto-publish, publish automático)
 *    e termos técnicos aceitos (whitelist auditável abaixo).
 * 4. Caça palavras inequivocamente inglesas com borda de palavra.
 *
 * Uso:
 *   node scripts/scan-strings-ptbr.mjs [caminhoDoProjeto]
 *   exit 0 = limpo; exit 1 = pelo menos uma ocorrência (lista na saída).
 *
 * O teste Playwright (`apps/web/e2e/marketingglobal-responsive.spec.ts`)
 * importa `escanear()` e falha se houver ocorrência — o scan é automatizado.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// Palavras inequivocamente inglesas (não existem com esse sentido no pt-BR).
const PALAVRAS_INGLES = [
  "the", "and", "but", "with", "without", "from", "into", "onto", "under",
  "again", "you", "your", "yours", "we", "our", "ours", "they", "their",
  "them", "this", "that", "these", "those", "there", "here", "what", "when",
  "where", "why", "who", "how", "is", "are", "was", "were", "been", "being",
  "does", "did", "could", "would", "should", "shall", "might", "must",
  "please", "click", "save", "saved", "cancel", "submitting", "loading",
  "searching", "close", "back", "next", "previous", "delete", "edit",
  "create", "add", "choose", "show", "hide", "results", "error", "failed",
  "failure", "success", "pending", "ready", "approve", "approved", "reject",
  "rejected", "settings", "account", "accounts", "password", "user", "users",
  "name", "date", "model", "models", "provider", "providers", "campaign",
  "campaigns", "scopes", "new", "old", "all", "none", "search", "filter",
  "filters", "sort", "required", "optional", "choose one", "select one",
  "not found", "no data", "no results", "no items", "no records", "are you",
]

// Termos técnicos/empréstimos aceitos no domínio (auditáveis aqui).
const WHITELIST_PALAVRAS = [
  "dashboard", "analytics", "brief", "briefs", "job", "jobs", "asset",
  "assets", "kanban", "short", "shorts", "carrossel", "upload", "download",
  "downloads", "link", "links", "thumbnail", "hash", "tag", "tags", "remix",
  "debug", "refresh", "default", "render", "pipeline", "workflow", "template",
  "oauth", "utm", "url", "uri", "uuid", "json", "xml", "csv", "zip", "api",
  "llm", "tts", "mvp", "kpi", "roi", "ctr", "png", "jpg", "jpeg", "gif",
  "webp", "mp4", "mp3", "html", "css", "docker", "youtube", "google",
  "instagram", "tiktok", "linkedin", "openai", "ollama", "sora", "gpt",
  "flux", "iso", "brand", "kit", "time", "e-mail", "email", "login", "pix",
  "canva", "chatgpt", "android", "ios", "desktop", "mobile", "online",
  "offline", "status", "total", "data", "final", "material", "app", "apps",
]

// Frases canônicas do produto que contêm termo inglês — mantidas por decisão.
const FRASES_PERMITIDAS = [
  "auto-publish",
  "publish automático",
  "publish automático",
  "liberada para publish automático",
]

const PROPS_DE_UI = [
  "label", "title", "description", "helperText", "placeholder", "aria-label",
  "alt", "newLabel", "submitLabel", "titulo", "descricao", "descricaoCurta",
]

const ARQIVOS_OBRIGATORIOS = (raizProjeto) => {
  const dirTelas = path.join(raizProjeto, "screens")
  const arquivos = []
  if (existsSync(dirTelas)) {
    for (const nome of readdirSync(dirTelas)) {
      if (!/\.tsx?$/.test(nome)) continue
      if (nome.includes(".test.")) continue
      arquivos.push(path.join(dirTelas, nome))
    }
  }
  for (const rel of ["config.ts", "config.json", "schema.ts"]) {
    const p = path.join(raizProjeto, rel)
    if (existsSync(p)) arquivos.push(p)
  }
  return arquivos
}

function heTecnica(txt) {
  // enum/id/caminho/URL/valor composto sem espaço E com sinal técnico ⇒ não é texto de UI
  const semEspaco = !/\s/.test(txt.trim())
  const temSinalTecnico = /[_\-/:#%?=.+\\]/.test(txt)
  return semEspaco && temSinalTecnico
}

function limparTrecho(txt) {
  let s = txt
  for (const frase of FRASES_PERMITIDAS) {
    s = s.replace(new RegExp(frase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ")
  }
  s = s.replace(/https?:\/\/\S+/gi, " ").replace(/\b[\w.-]+\/[\w./-]+\b/g, " ")
  s = s.replace(/\$\{[^}`]*\}/g, " ")
  return s
}

function procurar(txt) {
  if (heTecnica(txt)) return []
  const limpo = " " + limparTrecho(txt) + " "
  const achados = []
  for (const palavra of PALAVRAS_INGLES) {
    const re = new RegExp(
      `(^|[^A-Za-zÀ-ÿ0-9_])${palavra.replace(/ /g, "\\s+")}([^A-Za-zÀ-ÿ0-9_]|$)`,
      "i",
    )
    if (!re.test(limpo)) continue
    // ignora se a palavra só ocorre dentro de token da whitelist
    const semWhitelist = limpo
      .split(/([A-Za-zÀ-ÿ-]+)/g)
      .filter((t) => !WHITELIST_PALAVRAS.includes(t.toLowerCase()))
      .join(" ")
    if (re.test(" " + semWhitelist + " ")) achados.push(palavra)
  }
  return achados
}

function* linhas(txt) {
  let n = 0
  for (const linha of txt.split("\n")) yield [++n, linha]
}

function extrairTsTs(arquivo) {
  const conteudo = readFileSync(arquivo, "utf8")
  const ocorrencias = []
  const propRe = new RegExp(
    `\\b(?:${PROPS_DE_UI.join("|")})\\s*[=:]\\s*(?:"([^"]*)"|'([^']*)'|\`([^\`]*)\`)`,
    "g",
  )
  const jsxRe = />([^<>{}\n]*[A-Za-zÀ-ÿ]{2}[^<>{}\n]*)<\//g
  const columnRe = /columnLabels:\s*\{([^}]*)\}/g
  for (const [num, linha] of linhas(conteudo)) {
    const trim = linha.trim()
    if (trim.startsWith("*") || trim.startsWith("//") || trim.startsWith("/*")) continue
    for (const re of [propRe, jsxRe, columnRe]) {
      re.lastIndex = 0
      let m
      while ((m = re.exec(linha))) {
        const candidatas = m[1] !== undefined ? [m[1]] : [m[2] ?? m[3] ?? m[1]]
        for (const cand of candidatas.concat(
          re === columnRe ? (linha.match(/:\s*"([^"]+)"/g) ?? []).map((x) => x.split('"')[1]) : [],
        )) {
          if (!cand) continue
          const palavras = procurar(cand)
          if (palavras.length) ocorrencias.push({ arquivo, num, texto: cand.trim(), palavras })
        }
      }
    }
  }
  return ocorrencias
}

function extrairJson(arquivo) {
  const dados = JSON.parse(readFileSync(arquivo, "utf8"))
  const ocorrencias = []
  const chavesUi = new Set([...PROPS_DE_UI, "columnLabels"])
  const visita = (no, chavePai, linhaAprox) => {
    if (no === null || no === undefined) return
    if (typeof no === "string") {
      if (chavesUi.has(chavePai) && chavePai !== "columnLabels") {
        const palavras = procurar(no)
        if (palavras.length) ocorrencias.push({ arquivo, num: linhaAprox ?? 0, texto: no.trim(), palavras })
      }
      return
    }
    if (Array.isArray(no)) {
      for (const item of no) visita(item, chavePai, linhaAprox)
      return
    }
    for (const [chave, valor] of Object.entries(no)) {
      if (chave === "columnLabels" && valor && typeof valor === "object") {
        for (const rotulo of Object.values(valor)) {
          if (typeof rotulo === "string") {
            const palavras = procurar(rotulo)
            if (palavras.length) ocorrencias.push({ arquivo, num: linhaAprox ?? 0, texto: rotulo.trim(), palavras })
          }
        }
        continue
      }
      visita(valor, chave, linhaAprox)
    }
  }
  visita(dados, "", 0)
  return ocorrencias
}

/** Executa o scan completo. Retorna a lista de ocorrências (vazia = limpo). */
export function escanear(raizProjeto) {
  const ocorrencias = []
  for (const arquivo of ARQIVOS_OBRIGATORIOS(raizProjeto)) {
    try {
      if (arquivo.endsWith(".json")) ocorrencias.push(...extrairJson(arquivo))
      else ocorrencias.push(...extrairTsTs(arquivo))
    } catch (erro) {
      ocorrencias.push({ arquivo, num: 0, texto: `FALHA AO LER: ${erro.message}`, palavras: ["scan-error"] })
    }
  }
  return ocorrencias
}

const executandoDireto =
  process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])

if (executandoDireto) {
  const alvo = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "projects", "marketingglobal")
  const ocorrencias = escanear(alvo)
  if (!ocorrencias.length) {
    console.log(`✓ pt-BR limpo em ${alvo}`)
    process.exit(0)
  }
  console.error(`✗ ${ocorrencias.length} ocorrência(s) de texto não pt-BR:`)
  for (const o of ocorrencias) {
    console.error(`  ${path.relative(process.cwd(), o.arquivo)}:${o.num} [${o.palavras.join(", ")}] "${o.texto}"`)
  }
  process.exit(1)
}
