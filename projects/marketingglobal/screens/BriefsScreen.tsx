/**
 * BriefsScreen — Planejamento › Briefs (macro #11, subtarefa 6 — FR-01.2).
 *
 * Fluxo de criação/edição de briefs com a seção **"Agente e modelos por
 * etapa"**: agente do brief + override por etapa (roteiro, imagem, vídeo,
 * voz/TTS) com selectores alimentados por `provedores_modelos` ATIVOS
 * filtrados por tipo, gravando `briefs.modeloOverrides` no contrato exato já
 * consumido pelos pipelines — a tela não inventa shape:
 *
 * - `apps/api/src/modules/orquestrador/pipelines/arte.ts` (`resolverLinhaImagem`):
 *   lê `briefs.modeloOverrides.imagem` como objeto com `providerId` (número
 *   da linha do catálogo; vence), `modelo` (nome, fallback case-insensitive)
 *   e `prompt` (string opcional);
 * - `pipelines/carrossel.ts`: mesma leitura para `.imagem`;
 * - `pipelines/video.ts` (`resolverLinhaAtiva`): `.roteiro` (tipo llm) e
 *   `.imagem` (tipo image), mesmo shape;
 * - `pipelines/video/tts.ts` (`resolverLinhaTts`): `.tts` (tipo tts) — a
 *   CHAVE É `tts`, não `voz` — com `providerId`/`modelo`;
 * - etapa `video` ainda não tem consumidor no backend, mas o tipo existe no
 *   catálogo (schema.ts `provedores_modelos.tipo` enum: llm|image|video|tts);
 *   o seletor grava a mesma forma `{ providerId, modelo }` para não exigir
 *   migração de JSON quando o pipeline de vídeo consumir.
 *
 * Chaves fora das etapas (ex.: `referencias[]` anexadas pelo serviço de reuso
 * de assets — apps/api/src/modules/assets) são PRESERVADAS: o editor
 * estruturado faz merge por chave e nunca reescreve o objeto inteiro.
 *
 * Modo especialista (textarea JSON cru) mantém sincronismo bidirecional:
 * seleção estruturada regenera o texto; edição do texto reprojeta os
 * seletores; JSON inválido degrada com aviso (seletores desabilitados,
 * gravação bloqueada) SEM perder o texto digitado/salvo.
 *
 * A tela NÃO muda o backend de resolução: a precedência do orquestrador
 * (`briefs.modeloOverrides` > `agentes_config.modelo_default_id` > 1ª linha
 * ativa) vive em geracao.service.ts e nos pipelines. Brief sem override continua
 * usando o default do agente exatamente como hoje.
 *
 * A declaração cadastro de referência (`briefs_cadastro` em config.ts/
 * config.json) permanece como fonte de verdade dos campos/máscaras do CRUD
 * genérico (precedente Provedores/Agentes). A tela grava exatamente as mesmas
 * colunas camelCase do CRUD genérico (espelho schema.ts/briefs); `status`
 * NUNCA sai do corpo — transições somente pelo fluxo de aprovação (backend).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ReactNode } from "react"
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  MenuItem,
  Paper,
  Select,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from "@mui/material"
import AddCircleOutlineRoundedIcon from "@mui/icons-material/AddCircleOutlineRounded"
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded"
import type { CustomScreenComponent } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-briefs"

const SLUG = "marketingglobal"

const PAGINA_TAM = 100
const PAGINAS_MAX = 10

/** Perfis com escrita no CRUD genérico (mesma lista das telas do macro). */
const PERFIS_ESCRITA = ["admin", "gerente", "operador"]

// ---------------------------------------------------------------------------
// Tipos (linhas camelCase do CRUD genérico — espelho schema.ts/briefs)
// ---------------------------------------------------------------------------

interface BriefRow {
  id: number
  titulo: string
  tema: string
  objetivo: string | null
  formato: string | null
  campanhaId: number | null
  canalId: number | null
  prazo: string | null
  agenteId: number | null
  /** Coluna json — objeto livre; chaves de etapa descritas no cabeçalho. */
  modeloOverrides: unknown
  status: string | null
  observacoes: string | null
  criadoPor: string | null
}

interface AgenteRow {
  id: number
  nome: string
  ativo: boolean | null
}

interface ModeloRow {
  id: number
  nome: string
  tipo: string | null
  ativo: boolean | null
}

interface NomeRow {
  id: number
  nome: string
}

interface Paginacao<T> {
  items?: T[]
  total?: number
}

/** Entrada de etapa no contrato dos pipelines (providerId vence; modelo é
 * fallback por nome; prompt só é lido para roteiro/imagem). */
interface OverrideEtapa {
  providerId?: number
  modelo?: string
  prompt?: string
  [chaveExtra: string]: unknown
}

type OverridesJson = Record<string, unknown>

// ---------------------------------------------------------------------------
// Etapas da seção "Agente e modelos por etapa"
// ---------------------------------------------------------------------------

type EtapaTipo = "llm" | "image" | "video" | "tts"

interface EtapaDef {
  /** Chave EXATA dentro de briefs.modeloOverrides lida pelo pipeline. */
  chave: "roteiro" | "imagem" | "video" | "tts"
  label: string
  tipo: EtapaTipo
  /** Etapas cujo `prompt` é consumido (arte.ts/carrossel.ts/video.ts). */
  aceitaPrompt: boolean
}

const ETAPAS: EtapaDef[] = [
  { chave: "roteiro", label: "Roteiro (LLM)", tipo: "llm", aceitaPrompt: true },
  { chave: "imagem", label: "Imagem", tipo: "image", aceitaPrompt: true },
  { chave: "video", label: "Vídeo", tipo: "video", aceitaPrompt: false },
  { chave: "tts", label: "Voz (TTS)", tipo: "tts", aceitaPrompt: false },
]

/** Labels dos enums (espelho FORMATOS/OBJETIVOS/STATUS_BRIEF de config.ts e
 * dos mysqlEnum de schema.ts — valores exatos, rótulo só humanizado). */
const OBJETIVO_LABELS: Record<string, string> = {
  atrair: "Atrair",
  vender: "Vender",
  provar: "Provar",
  educar: "Educar",
}

const FORMATO_LABELS: Record<string, string> = {
  arte: "Arte",
  video_30s: "Vídeo 30s",
  video_60s: "Vídeo 60s",
  short: "Short",
  carrossel: "Carrossel",
}

const STATUS_LABELS: Record<string, string> = {
  rascunho: "Rascunho",
  aprovado_geracao: "Aprovado (geração)",
  em_producao: "Em produção",
  concluido: "Concluído",
  cancelado: "Cancelado",
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function ehAtivo(valor: unknown): boolean {
  return valor === true || valor === 1 || valor === "1"
}

function ehObjeto(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor)
}

/**
 * Mensagem legível de erro vinda do ApiClientError. `details` pode vir como
 * `{ motivo }` (extensões de escopo) ou como lista de issues do Zod
 * (`{ caminho, problema }` do BadRequestException do CRUD genérico).
 */
function textoDoErro(erro: unknown): string {
  if (erro && typeof erro === "object") {
    const bruto = erro as { message?: unknown; details?: unknown; status?: unknown }
    const d = bruto.details
    if (d && typeof d === "object" && !Array.isArray(d)) {
      const motivo = (d as { motivo?: unknown }).motivo
      if (typeof motivo === "string" && motivo.trim().length > 0) return motivo.trim()
    }
    if (Array.isArray(d) && d.length > 0) {
      const questoes = d
        .map((item) => {
          if (item && typeof item === "object") {
            const q = item as { caminho?: unknown; problema?: unknown }
            if (typeof q.caminho === "string" && typeof q.problema === "string") {
              return `${q.caminho}: ${q.problema}`
            }
          }
          return null
        })
        .filter((s): s is string => s !== null)
      if (questoes.length > 0) return questoes.join(" · ")
    }
    if (typeof bruto.message === "string" && bruto.message.trim().length > 0) {
      return bruto.message.trim()
    }
    const status = bruto.status
    if (typeof status === "number") return `A API respondeu ${String(status)}.`
  }
  return "Erro inesperado ao falar com a API."
}

function celulaEstilo(): object {
  return { borderBottom: 1, borderColor: "divider", py: 0.75 }
}

/** Data local de hoje como yyyy-mm-dd (comparável com o input type=date). */
function hojeISO(): string {
  const agora = new Date()
  const mes = String(agora.getMonth() + 1).padStart(2, "0")
  const dia = String(agora.getDate()).padStart(2, "0")
  return `${String(agora.getFullYear())}-${mes}-${dia}`
}

// ---------------------------------------------------------------------------
// Contrato `modeloOverrides` — funções puras (testadas em
// __tests__/BriefsScreen.test.tsx contra o shape lido pelos pipelines)
// ---------------------------------------------------------------------------

/** Normaliza o valor da coluna json para objeto de trabalho (null/inválido → null). */
export function normalizarOverrides(bruto: unknown): OverridesJson | null {
  return ehObjeto(bruto) ? bruto : null
}

/**
 * Projeta o valor do seletor de uma etapa a partir da entrada salva.
 * - sem entrada / entrada não-objeto → "" (usa default do agente; entradas
 *   fora do padrão permanecem intocadas no merge e são visíveis apenas no
 *   modo especialista);
 * - providerId (ou nome compatível) resolve para linha ATIVA do tipo → id;
 * - resolve para linha inatacável (inativa, tipo errado ou sumida) → id
 *   atual + rótulo desabilitado (honestidade: não apagamos em silêncio).
 */
export function projetarValorEtapa(
  entrada: unknown,
  etapa: EtapaDef,
  modelos: ModeloRow[],
): { valor: string; rotuloPreservado?: string } {
  if (!ehObjeto(entrada)) return { valor: "" }
  const alvo = resolverLinhaDaEntrada(entrada, etapa, modelos)
  if (!alvo) {
    const pid = Number(entrada.providerId)
    if (Number.isFinite(pid) && pid > 0) {
      return { valor: String(pid), rotuloPreservado: `modelo #${String(pid)} (indisponível)` }
    }
    return { valor: "" }
  }
  if (!ehAtivo(alvo.row.ativo) || alvo.row.tipo !== etapa.tipo) {
    const motivo = !ehAtivo(alvo.row.ativo) ? "inativo" : "tipo incompatível"
    return { valor: String(alvo.row.id), rotuloPreservado: `${alvo.row.nome} (${motivo})` }
  }
  return { valor: String(alvo.row.id) }
}

function resolverLinhaDaEntrada(
  entrada: Record<string, unknown>,
  etapa: EtapaDef,
  modelos: ModeloRow[],
): { row: ModeloRow } | null {
  const pid = Number(entrada.providerId)
  if (Number.isFinite(pid) && pid > 0) {
    const porId = modelos.find((m) => Number(m.id) === pid)
    if (porId) return { row: porId }
    // providerId sem linha não é resolúvel; tenta o nome como os pipelines.
  }
  const nome = typeof entrada.modelo === "string" ? entrada.modelo.trim().toLowerCase() : ""
  if (nome.length > 0) {
    const porNome = modelos.find((m) => m.nome.trim().toLowerCase() === nome)
    if (porNome) return { row: porNome }
  }
  return null
}

/**
 * Merge de override de UMA etapa preservando todas as outras chaves do objeto
 * (ex.: `referencias[]`). `valor === ""` remove a chave (volta ao default do
 * agente). A entrada resultante é o shape lido pelos pipelines:
 * `{ providerId, modelo }` (+ campos pré-existentes, ex.: `prompt`).
 */
export function mesclarEtapa(
  atual: OverridesJson,
  etapa: EtapaDef,
  valor: string,
  modelos: ModeloRow[],
): OverridesJson {
  const proximo: OverridesJson = { ...atual }
  if (valor === "") {
    delete proximo[etapa.chave]
    return proximo
  }
  const linha = modelos.find((m) => Number(m.id) === Number(valor))
  const anterior = ehObjeto(atual[etapa.chave]) ? (atual[etapa.chave] as OverridesJson) : {}
  const entrada: OverrideEtapa = {
    ...(anterior as OverrideEtapa),
    providerId: Number(valor),
  }
  if (linha) entrada.modelo = linha.nome
  proximo[etapa.chave] = entrada
  return proximo
}

/** Merge do `prompt` de uma etapa (roteiro/imagem — únicos consumidores).
 * Vazio remove a chave `prompt`; entrada inteira só existe com modelo. */
export function mesclarPrompt(
  atual: OverridesJson,
  etapa: EtapaDef,
  prompt: string,
): OverridesJson {
  const proximo: OverridesJson = { ...atual }
  const bruto = proximo[etapa.chave]
  if (!ehObjeto(bruto)) return proximo
  const entrada: OverridesJson = { ...bruto }
  const limpo = prompt.trim()
  if (limpo.length === 0) delete entrada.prompt
  else entrada.prompt = limpo
  proximo[etapa.chave] = entrada
  return proximo
}

/** Contagem de chaves de etapa presentes em um objeto de overrides (grade). */
function chavesDeEtapaPresentes(overrides: unknown): string[] {
  const obj = normalizarOverrides(overrides)
  if (!obj) return []
  return ETAPAS.filter((e) => obj[e.chave] !== undefined).map((e) => e.chave)
}

// ---------------------------------------------------------------------------
// Estado do formulário
// ---------------------------------------------------------------------------

interface FormBrief {
  modo: "novo" | "editar"
  linhaId?: number
  titulo: string
  tema: string
  objetivo: string
  formato: string
  /** "" = nenhuma. */
  campanhaId: string
  canalId: string
  agenteId: string
  /** "" = sem prazo; yyyy-mm-dd. */
  prazo: string
  observacoes: string
  criadoPor: string
  /** Objeto de trabalho do override (fonte dos seletores estruturados). */
  overrides: OverridesJson
  /** Texto do modo especialista (sempre sincronizado com `overrides`). */
  jsonTexto: string
  /** true → modo especialista exposto. */
  especialista: boolean
  /** Mensagem quando o JSON do modo especialista não é um objeto válido. */
  jsonErro: string | null
  /** Status da linha editada (somente leitura — transições pelo backend). */
  statusAtual: string | null
  /** Prazo salvo na linha (para não revalidar minDate contra valor intocado). */
  prazoOriginal: string | null
}

interface ModalExcluirState {
  linhaId: number
  linhaTitulo: string
}

interface Feedback {
  tipo: "ok" | "erro" | "info"
  titulo: string
}

function formVazio(): FormBrief {
  return {
    modo: "novo",
    titulo: "",
    tema: "",
    objetivo: "",
    formato: "",
    campanhaId: "",
    canalId: "",
    agenteId: "",
    prazo: "",
    observacoes: "",
    criadoPor: "",
    overrides: {},
    jsonTexto: "",
    especialista: false,
    jsonErro: null,
    statusAtual: null,
    prazoOriginal: null,
  }
}

// ---------------------------------------------------------------------------
// Linha da grade
// ---------------------------------------------------------------------------

interface LinhaBriefProps {
  linha: BriefRow
  rotuloCampanha: string
  rotuloCanal: string
  rotuloAgente: string
  chavesOverrides: string[]
  podeEscrever: boolean
  ocupado: boolean
  onEditar: (linha: BriefRow) => void
  onExcluir: (linha: BriefRow) => void
}

function LinhaBrief({
  linha,
  rotuloCampanha,
  rotuloCanal,
  rotuloAgente,
  chavesOverrides,
  podeEscrever,
  ocupado,
  onEditar,
  onExcluir,
}: LinhaBriefProps): ReactNode {
  const statusRotulo = linha.status ? (STATUS_LABELS[linha.status] ?? linha.status) : "rascunho"
  return (
    <TableRow data-testid={`linha-brief-${String(linha.id)}`}>
      <TableCell sx={celulaEstilo()}>{String(linha.id)}</TableCell>
      <TableCell sx={celulaEstilo()}>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>
          {linha.titulo}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {linha.tema}
        </Typography>
      </TableCell>
      <TableCell sx={celulaEstilo()}>
        {linha.objetivo ? OBJETIVO_LABELS[linha.objetivo] ?? linha.objetivo : "—"}
      </TableCell>
      <TableCell sx={celulaEstilo()}>
        {linha.formato ? FORMATO_LABELS[linha.formato] ?? linha.formato : "—"}
      </TableCell>
      <TableCell sx={celulaEstilo()}>{rotuloCampanha}</TableCell>
      <TableCell sx={celulaEstilo()}>{rotuloCanal}</TableCell>
      <TableCell sx={celulaEstilo()}>{rotuloAgente}</TableCell>
      <TableCell sx={celulaEstilo()}>
        {chavesOverrides.length > 0 ? (
          <Stack direction="row" spacing={0.5} data-testid={`chips-overrides-${String(linha.id)}`}>
            {chavesOverrides.map((chave) => (
              <Chip key={chave} size="small" label={chave} variant="outlined" />
            ))}
          </Stack>
        ) : (
          <Typography variant="caption" color="text.secondary" data-testid={`sem-overrides-${String(linha.id)}`}>
            default do agente
          </Typography>
        )}
      </TableCell>
      <TableCell sx={celulaEstilo()}>{linha.prazo ?? "—"}</TableCell>
      <TableCell sx={celulaEstilo()}>
        <Chip size="small" label={statusRotulo} data-testid={`chip-status-${String(linha.id)}`} />
      </TableCell>
      <TableCell sx={celulaEstilo()} align="right">
        <Button
          size="small"
          onClick={() => onEditar(linha)}
          disabled={!podeEscrever || ocupado}
          data-testid={`botao-editar-${String(linha.id)}`}
          sx={{ minHeight: 44 }}
        >
          Editar
        </Button>
        <Button
          size="small"
          color="error"
          onClick={() => onExcluir(linha)}
          disabled={!podeEscrever || ocupado}
          data-testid={`botao-excluir-${String(linha.id)}`}
          sx={{ minHeight: 44 }}
        >
          Excluir
        </Button>
      </TableCell>
    </TableRow>
  )
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

const BriefsScreen: CustomScreenComponent = function BriefsScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`
  const podeEscrever = PERFIS_ESCRITA.includes(auth?.projeto?.perfil ?? "")

  const [linhas, setLinhas] = useState<BriefRow[]>([])
  const [modelos, setModelos] = useState<ModeloRow[]>([])
  const [agentes, setAgentes] = useState<AgenteRow[]>([])
  const [campanhas, setCampanhas] = useState<NomeRow[]>([])
  const [canais, setCanais] = useState<NomeRow[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  /** `novo` | `editar-<id>` | `excluir-<id>` | null. */
  const [ocupado, setOcupado] = useState<string | null>(null)
  const [form, setForm] = useState<FormBrief | null>(null)
  const [modalExcluir, setModalExcluir] = useState<ModalExcluirState | null>(null)
  const [erroForm, setErroForm] = useState<string | null>(null)

  const geracaoCargaRef = useRef(0)

  /** Modelos ativos por tipo — único conjunto selecionável por etapa. */
  const modelosAtivosPorTipo = useMemo(() => {
    const mapa = new Map<EtapaTipo, ModeloRow[]>()
    for (const etapa of ETAPAS) {
      mapa.set(
        etapa.tipo,
        modelos.filter((m) => ehAtivo(m.ativo) && m.tipo === etapa.tipo),
      )
    }
    return mapa
  }, [modelos])

  // ---- Carga ---------------------------------------------------------------

  const pegarPaginas = useCallback(
    async <T,>(resource: string): Promise<T[]> => {
      if (!bundle) return []
      const acumulado: T[] = []
      for (let pagina = 1; pagina <= PAGINAS_MAX; pagina++) {
        const resposta = await bundle.http.request<Paginacao<T>>(
          "GET",
          `${prefixo}/${resource}`,
          { query: { page: pagina, pageSize: PAGINA_TAM }, auth: "access" },
        )
        const lote = resposta?.items ?? []
        acumulado.push(...lote)
        const total = typeof resposta?.total === "number" ? resposta.total : acumulado.length
        if (lote.length === 0 || acumulado.length >= total) break
      }
      return acumulado
    },
    [bundle, prefixo],
  )

  const carregar = useCallback(async () => {
    if (!bundle) {
      setCarregando(false)
      setErroCarga("Sessão indisponível — faça login para gerenciar briefs.")
      return
    }
    const geracao = ++geracaoCargaRef.current
    setCarregando(true)
    setErroCarga(null)
    try {
      // Catálogo completo (não só ativos): a tela precisa ROTULAR overrides
      // apontando para linha inativa/sumida; o seletor filtra ativos por tipo.
      const [b, m, a, c, ca] = await Promise.all([
        pegarPaginas<BriefRow>("briefs"),
        pegarPaginas<ModeloRow>("provedores_modelos"),
        pegarPaginas<AgenteRow>("agentes_config"),
        pegarPaginas<NomeRow>("campanhas"),
        pegarPaginas<NomeRow>("canais"),
      ])
      if (geracao !== geracaoCargaRef.current) return
      // Mais recentes primeiro (mesma ordem da grade genérica por id desc).
      b.sort((x, y) => Number(y.id) - Number(x.id))
      setLinhas(b)
      setModelos(m)
      setAgentes(a)
      setCampanhas(c)
      setCanais(ca)
    } catch (erro) {
      if (geracao !== geracaoCargaRef.current) return
      setErroCarga(textoDoErro(erro))
    } finally {
      if (geracao === geracaoCargaRef.current) setCarregando(false)
    }
  }, [bundle, pegarPaginas])

  useEffect(() => {
    void carregar()
  }, [carregar])

  // ---- Criar / editar ------------------------------------------------------

  const abrirNovo = useCallback(() => {
    setErroForm(null)
    setFeedback(null)
    setForm({ ...formVazio(), modo: "novo" })
  }, [])

  const abrirEditar = useCallback((linha: BriefRow) => {
    setErroForm(null)
    setFeedback(null)
    const bruto = linha.modeloOverrides
    const obj = normalizarOverrides(bruto)
    const degradado = bruto !== null && bruto !== undefined && obj === null
    setForm({
      modo: "editar",
      linhaId: linha.id,
      titulo: linha.titulo ?? "",
      tema: linha.tema ?? "",
      objetivo: linha.objetivo ?? "",
      formato: linha.formato ?? "",
      campanhaId: linha.campanhaId === null || linha.campanhaId === undefined ? "" : String(linha.campanhaId),
      canalId: linha.canalId === null || linha.canalId === undefined ? "" : String(linha.canalId),
      agenteId: linha.agenteId === null || linha.agenteId === undefined ? "" : String(linha.agenteId),
      prazo: linha.prazo ?? "",
      observacoes: linha.observacoes ?? "",
      criadoPor: linha.criadoPor ?? "",
      overrides: obj ?? {},
      jsonTexto:
        obj !== null && Object.keys(obj).length > 0
          ? JSON.stringify(obj, null, 2)
          : degradado
            ? JSON.stringify(bruto, null, 2)
            : "",
      especialista: degradado,
      jsonErro: degradado
        ? "O JSON salvo em modeloOverrides não é um objeto — o conteúdo está preservado abaixo; corrija-o para habilitar os seletores por etapa."
        : null,
      statusAtual: linha.status,
      prazoOriginal: linha.prazo,
    })
  }, [])

  /** Atualização estruturada de uma etapa: regenera o texto do especialista. */
  const alterarEtapa = useCallback(
    (etapa: EtapaDef, valor: string) => {
      setForm((f) => {
        if (!f || f.jsonErro !== null) return f
        const overrides = mesclarEtapa(f.overrides, etapa, valor, modelos)
        return { ...f, overrides, jsonTexto: objectoParaTexto(overrides) }
      })
    },
    [modelos],
  )

  const alterarPromptEtapa = useCallback((etapa: EtapaDef, prompt: string) => {
    setForm((f) => {
      if (!f || f.jsonErro !== null) return f
      const overrides = mesclarPrompt(f.overrides, etapa, prompt)
      return { ...f, overrides, jsonTexto: objectoParaTexto(overrides) }
    })
  }, [])

  /** Edição do modo especialista: parseia e reprojeta os seletores. */
  const alterarJsonTexto = useCallback((texto: string) => {
    setForm((f) => {
      if (!f) return f
      const bruto = texto.trim()
      if (bruto.length === 0) {
        return { ...f, jsonTexto: texto, overrides: {}, jsonErro: null }
      }
      try {
        const parsed: unknown = JSON.parse(bruto)
        if (!ehObjeto(parsed)) {
          throw new Error("não é um objeto JSON")
        }
        return { ...f, jsonTexto: texto, overrides: parsed, jsonErro: null }
      } catch {
        // Degrada com aviso SEM perder dados: o texto digitado permanece no
        // textarea, os seletores estruturados ficam desabilitados e a
        // gravação é bloqueada até a correção.
        return {
          ...f,
          jsonTexto: texto,
          jsonErro:
            "JSON inválido ou fora do formato (esperado: objeto { etapa: { providerId, modelo?, prompt? } ... }). O texto está preservado; os seletores por etapa ficam desativados até a correção.",
        }
      }
    })
  }, [])

  const validarEEnviar = useCallback(async () => {
    if (!bundle || !form || ocupado !== null) return

    const titulo = form.titulo.trim()
    const tema = form.tema.trim()
    if (titulo.length === 0) {
      setErroForm("Título é obrigatório.")
      return
    }
    if (tema.length === 0) {
      setErroForm("Tema é obrigatório.")
      return
    }
    if (form.objetivo === "") {
      setErroForm("Objetivo é obrigatório.")
      return
    }
    if (form.formato === "") {
      setErroForm("Formato é obrigatório.")
      return
    }
    if (form.jsonErro !== null) {
      setErroForm(
        "Corrija o JSON do modo especialista antes de salvar — nada foi perdido, o texto permanece no campo.",
      )
      return
    }
    // Regra "minDate hoje" (declaração do campo `prazo` na config): válida para
    // VALOR NOVO/ALTERADO; prazo antigo intocado na edição é preservado.
    if (form.prazo !== "" && form.prazo !== form.prazoOriginal && form.prazo < hojeISO()) {
      setErroForm("Prazo deve ser hoje ou depois (data mínima: hoje).")
      return
    }

    const corpo: Record<string, unknown> = {
      titulo,
      tema,
      objetivo: form.objetivo,
      formato: form.formato,
      modeloOverrides: Object.keys(form.overrides).length > 0 ? form.overrides : null,
    }
    const opcionais: Array<[string, string, number | null]> = [
      ["campanhaId", form.campanhaId, null],
      ["canalId", form.canalId, null],
      ["agenteId", form.agenteId, null],
    ]
    for (const [chave, valor] of opcionais) {
      const num = valor === "" ? null : Number(valor)
      if (form.modo === "editar" || num !== null) corpo[chave] = num
    }
    if (form.modo === "editar" || form.prazo !== "") corpo.prazo = form.prazo === "" ? null : form.prazo
    if (form.modo === "editar" || form.observacoes.trim() !== "") corpo.observacoes = form.observacoes.trim() || null
    if (form.modo === "editar" || form.criadoPor.trim() !== "") corpo.criadoPor = form.criadoPor.trim() || null
    // `status` NUNCA entra no corpo — transições somente pelo fluxo de
    // aprovação (backend). Espelha insertable/editable false da config.

    const alvo =
      form.modo === "novo"
        ? `${prefixo}/briefs`
        : `${prefixo}/briefs/${String(form.linhaId)}`

    setOcupado(form.modo === "novo" ? "novo" : `editar-${String(form.linhaId)}`)
    setErroForm(null)
    try {
      await bundle.http.request<unknown>(
        form.modo === "novo" ? "POST" : "PUT",
        alvo,
        { body: corpo, auth: "access" },
      )
      const qtdOverrides = Object.keys(form.overrides).length
      setFeedback({
        tipo: "ok",
        titulo:
          form.modo === "novo"
            ? `Brief "${titulo}" criado — ${qtdOverrides === 0 ? "sem override (usa o default do agente)" : `${String(qtdOverrides)} override(s) de modelo registrados`}.`
            : `Brief "${titulo}" atualizado — precedência do orquestrador: modeloOverrides > default do agente > 1ª ativa.`,
      })
      setForm(null)
      await carregar()
    } catch (erro) {
      setErroForm(`Não foi possível salvar: ${textoDoErro(erro)}`)
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregar, form, ocupado, prefixo])

  // ---- Excluir (CRUD genérico, com confirmação) ----------------------------

  const abrirExcluir = useCallback((linha: BriefRow) => {
    setFeedback(null)
    setModalExcluir({ linhaId: linha.id, linhaTitulo: linha.titulo })
  }, [])

  const confirmarExcluir = useCallback(async () => {
    if (!bundle || !modalExcluir || ocupado !== null) return
    const { linhaId, linhaTitulo } = modalExcluir
    setOcupado(`excluir-${String(linhaId)}`)
    try {
      await bundle.http.request<unknown>(
        "DELETE",
        `${prefixo}/briefs/${String(linhaId)}`,
        { auth: "access" },
      )
      setModalExcluir(null)
      setFeedback({ tipo: "ok", titulo: `Brief "${linhaTitulo}" removido.` })
      await carregar()
    } catch (erro) {
      setModalExcluir(null)
      setFeedback({ tipo: "erro", titulo: `Não foi possível excluir: ${textoDoErro(erro)}` })
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregar, modalExcluir, ocupado, prefixo])

  const podeSalvarForm = useMemo(() => form !== null && ocupado === null, [form, ocupado])

  // ---- Render ----------------------------------------------------------------

  return (
    <Box sx={{ p: 0.5 }}>
      <Stack
        direction="row"
        alignItems="center"
        justifyContent="space-between"
        spacing={1}
        sx={{ mb: 1, flexWrap: "wrap", gap: 1 }}
      >
        <Typography variant="h6" sx={{ fontWeight: 800 }}>
          Briefs
        </Typography>
        <Stack direction="row" spacing={1}>
          <Button
            size="small"
            startIcon={<RefreshRoundedIcon />}
            onClick={() => void carregar()}
            disabled={carregando || ocupado !== null}
            data-testid="botao-atualizar"
            sx={{ minHeight: 44, minWidth: 44 }}
          >
            Atualizar
          </Button>
          <Button
            size="small"
            variant="contained"
            startIcon={<AddCircleOutlineRoundedIcon />}
            onClick={abrirNovo}
            disabled={!podeEscrever || carregando || ocupado !== null}
            data-testid="botao-novo-brief"
            sx={{ minHeight: 44 }}
          >
            Novo brief
          </Button>
        </Stack>
      </Stack>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 1.5 }}>
        Briefs de criação — unidade de trabalho aprovada para geração. O form expõe{" "}
        <strong>Agente e modelos por etapa</strong>: overrides opcionais por etapa (roteiro,
        imagem, vídeo, voz/TTS) restritos a modelos ativos do tipo correspondente; sem override,
        vale o default do agente (precedência do orquestrador).
      </Typography>

      {!podeEscrever ? (
        <Alert severity="info" sx={{ mb: 1.5 }} data-testid="aviso-somente-leitura">
          Seu perfil consulta os briefs; criar, editar e excluir exigem admin/gerente/operador.
        </Alert>
      ) : null}

      {erroCarga ? (
        <Alert severity="error" sx={{ mb: 1.5 }} data-testid="erro-carga">
          {erroCarga}
        </Alert>
      ) : null}

      {feedback ? (
        <Alert
          severity={feedback.tipo === "ok" ? "success" : feedback.tipo === "erro" ? "error" : "info"}
          onClose={() => setFeedback(null)}
          sx={{ mb: 1.5 }}
          data-testid="feedback-acao"
        >
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {feedback.titulo}
          </Typography>
        </Alert>
      ) : null}

      {carregando ? (
        <Box data-testid="carregando" sx={{ display: "grid", placeItems: "center", py: 6 }}>
          <CircularProgress size={28} />
        </Box>
      ) : linhas.length === 0 ? (
        <Paper variant="outlined" data-testid="vazio-briefs" sx={{ p: 3, textAlign: "center" }}>
          <Typography variant="body1" sx={{ fontWeight: 600 }}>
            Nenhum brief cadastrado
          </Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            Crie em "Novo brief" — no form você escolhe o agente e, opcionalmente, o modelo de
            cada etapa da geração.
          </Typography>
        </Paper>
      ) : (
        <TableContainer component={Paper} variant="outlined" data-testid="grade-briefs">
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={celulaEstilo()}>ID</TableCell>
                <TableCell sx={celulaEstilo()}>Título</TableCell>
                <TableCell sx={celulaEstilo()}>Objetivo</TableCell>
                <TableCell sx={celulaEstilo()}>Formato</TableCell>
                <TableCell sx={celulaEstilo()}>Campanha</TableCell>
                <TableCell sx={celulaEstilo()}>Canal</TableCell>
                <TableCell sx={celulaEstilo()}>Agente</TableCell>
                <TableCell sx={celulaEstilo()}>Modelos por etapa</TableCell>
                <TableCell sx={celulaEstilo()}>Prazo</TableCell>
                <TableCell sx={celulaEstilo()}>Status</TableCell>
                <TableCell sx={celulaEstilo()} align="right">Ações</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {linhas.map((linha) => (
                <LinhaBrief
                  key={String(linha.id)}
                  linha={linha}
                  rotuloCampanha={
                    linha.campanhaId === null || linha.campanhaId === undefined
                      ? "—"
                      : campanhas.find((c) => Number(c.id) === Number(linha.campanhaId))?.nome ??
                        `#${String(linha.campanhaId)}`
                  }
                  rotuloCanal={
                    linha.canalId === null || linha.canalId === undefined
                      ? "—"
                      : canais.find((c) => Number(c.id) === Number(linha.canalId))?.nome ??
                        `#${String(linha.canalId)}`
                  }
                  rotuloAgente={
                    linha.agenteId === null || linha.agenteId === undefined
                      ? "—"
                      : (() => {
                          const ag = agentes.find((a) => Number(a.id) === Number(linha.agenteId))
                          if (!ag) return `#${String(linha.agenteId)}`
                          return ehAtivo(ag.ativo) ? ag.nome : `${ag.nome} (inativo)`
                        })()
                  }
                  chavesOverrides={chavesDeEtapaPresentes(linha.modeloOverrides)}
                  podeEscrever={podeEscrever}
                  ocupado={ocupado !== null}
                  onEditar={abrirEditar}
                  onExcluir={abrirExcluir}
                />
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      {/* Modal: criar/editar brief — seção "Agente e modelos por etapa". */}
      <Dialog
        open={form !== null}
        onClose={() => setForm(null)}
        maxWidth="md"
        fullWidth
        data-testid="dialog-brief"
      >
        <DialogTitle>{form?.modo === "editar" ? "Editar brief" : "Novo brief"}</DialogTitle>
        <DialogContent>
          {form && (
            <Stack spacing={2} sx={{ mt: 0.5 }}>
              {erroForm ? (
                <Alert severity="error" data-testid="erro-form">
                  {erroForm}
                </Alert>
              ) : null}

              {/* ---- Campos básicos (fonte: briefs_cadastro em config.ts) ---- */}
              <TextField
                label="Título"
                value={form.titulo}
                onChange={(e) => setForm((f) => (f ? { ...f, titulo: e.target.value } : f))}
                size="small"
                fullWidth
                required
                slotProps={{ htmlInput: { "data-testid": "input-titulo" } }}
              />
              <TextField
                label="Tema"
                value={form.tema}
                onChange={(e) => setForm((f) => (f ? { ...f, tema: e.target.value } : f))}
                size="small"
                fullWidth
                required
                slotProps={{ htmlInput: { "data-testid": "input-tema" } }}
              />
              <Stack direction="row" spacing={2} sx={{ flexWrap: "wrap", gap: 2 }}>
                <Box sx={{ flexGrow: 1, minWidth: 180 }}>
                  <Select
                    size="small"
                    fullWidth
                    displayEmpty
                    aria-label="Objetivo"
                    label="Objetivo"
                    value={form.objetivo}
                    onChange={(e) => setForm((f) => (f ? { ...f, objetivo: String(e.target.value) } : f))}
                    data-testid="select-objetivo"
                  >
                    <MenuItem value="" data-testid="opcao-objetivo-vazio">
                      — obrigatório —
                    </MenuItem>
                    {Object.entries(OBJETIVO_LABELS).map(([valor, label]) => (
                      <MenuItem key={valor} value={valor} data-testid={`opcao-objetivo-${valor}`}>
                        {label}
                      </MenuItem>
                    ))}
                  </Select>
                </Box>
                <Box sx={{ flexGrow: 1, minWidth: 180 }}>
                  <Select
                    size="small"
                    fullWidth
                    displayEmpty
                    aria-label="Formato"
                    label="Formato"
                    value={form.formato}
                    onChange={(e) => setForm((f) => (f ? { ...f, formato: String(e.target.value) } : f))}
                    data-testid="select-formato"
                  >
                    <MenuItem value="" data-testid="opcao-formato-vazio">
                      — obrigatório —
                    </MenuItem>
                    {Object.entries(FORMATO_LABELS).map(([valor, label]) => (
                      <MenuItem key={valor} value={valor} data-testid={`opcao-formato-${valor}`}>
                        {label}
                      </MenuItem>
                    ))}
                  </Select>
                </Box>
              </Stack>
              <Stack direction="row" spacing={2} sx={{ flexWrap: "wrap", gap: 2 }}>
                <Box sx={{ flexGrow: 1, minWidth: 180 }}>
                  <Select
                    size="small"
                    fullWidth
                    displayEmpty
                    aria-label="Campanha"
                    label="Campanha"
                    value={form.campanhaId}
                    onChange={(e) => setForm((f) => (f ? { ...f, campanhaId: String(e.target.value) } : f))}
                    data-testid="select-campanha"
                  >
                    <MenuItem value="" data-testid="opcao-campanha-nenhuma">
                      — nenhuma —
                    </MenuItem>
                    {campanhas.map((c) => (
                      <MenuItem key={String(c.id)} value={String(c.id)} data-testid={`opcao-campanha-${String(c.id)}`}>
                        {c.nome}
                      </MenuItem>
                    ))}
                  </Select>
                </Box>
                <Box sx={{ flexGrow: 1, minWidth: 180 }}>
                  <Select
                    size="small"
                    fullWidth
                    displayEmpty
                    aria-label="Canal"
                    label="Canal"
                    value={form.canalId}
                    onChange={(e) => setForm((f) => (f ? { ...f, canalId: String(e.target.value) } : f))}
                    data-testid="select-canal"
                  >
                    <MenuItem value="" data-testid="opcao-canal-nenhum">
                      — nenhum —
                    </MenuItem>
                    {canais.map((c) => (
                      <MenuItem key={String(c.id)} value={String(c.id)} data-testid={`opcao-canal-${String(c.id)}`}>
                        {c.nome}
                      </MenuItem>
                    ))}
                  </Select>
                </Box>
                <Box sx={{ flexGrow: 1, minWidth: 180 }}>
                  <TextField
                    label="Prazo"
                    type="date"
                    value={form.prazo}
                    onChange={(e) => setForm((f) => (f ? { ...f, prazo: e.target.value } : f))}
                    size="small"
                    fullWidth
                    slotProps={{ inputLabel: { shrink: true }, htmlInput: { "data-testid": "input-prazo" } }}
                    helperText="Data mínima: hoje (validado ao salvar)"
                  />
                </Box>
              </Stack>

              <Divider />

              {/* ---- Seção FR-01.2: Agente e modelos por etapa ---- */}
              <Typography variant="subtitle2" sx={{ fontWeight: 800 }} data-testid="titulo-secao-agente-modelos">
                Agente e modelos por etapa
              </Typography>
              <Box>
                <Select
                  size="small"
                  fullWidth
                  displayEmpty
                  aria-label="Agente do brief"
                  label="Agente do brief"
                  value={form.agenteId}
                  onChange={(e) => setForm((f) => (f ? { ...f, agenteId: String(e.target.value) } : f))}
                  data-testid="select-agente-brief"
                >
                  <MenuItem value="" data-testid="opcao-agente-nenhum">
                    — nenhum (default da esteira) —
                  </MenuItem>
                  {agentes.map((ag) => (
                    <MenuItem
                      key={String(ag.id)}
                      value={String(ag.id)}
                      data-testid={`opcao-agente-${String(ag.id)}`}
                    >
                      {ehAtivo(ag.ativo) ? ag.nome : `${ag.nome} (inativo)`}
                    </MenuItem>
                  ))}
                </Select>
                <Typography variant="caption" color="text.secondary" data-testid="aviso-agente-brief">
                  Agente executor do brief (mesma coluna do CRUD genérico). O modelo padrão do
                  agente vale para as etapas SEM override.
                </Typography>
              </Box>

              {ETAPAS.map((etapa) => {
                const entrada = form.overrides[etapa.chave]
                const { valor, rotuloPreservado } = projetarValorEtapa(entrada, etapa, modelos)
                const ativos = modelosAtivosPorTipo.get(etapa.tipo) ?? []
                const promptAtual =
                  etapa.aceitaPrompt && ehObjeto(entrada) && typeof entrada.prompt === "string"
                    ? entrada.prompt
                    : ""
                const temSelecao = valor !== ""
                return (
                  <Box key={etapa.chave} data-testid={`bloco-etapa-${etapa.chave}`}>
                    <Stack direction="row" spacing={2} sx={{ alignItems: "center", flexWrap: "wrap", gap: 1 }}>
                      <Typography variant="body2" sx={{ fontWeight: 700, minWidth: 120 }}>
                        {etapa.label}
                      </Typography>
                      <Select
                        size="small"
                        sx={{ minWidth: 260, flexGrow: 1 }}
                        displayEmpty
                        aria-label={`Modelo da etapa ${etapa.label}`}
                        value={valor}
                        disabled={!podeEscrever || form.jsonErro !== null}
                        onChange={(e) => alterarEtapa(etapa, String(e.target.value))}
                        data-testid={`select-etapa-${etapa.chave}`}
                      >
                        <MenuItem value="" data-testid={`opcao-etapa-${etapa.chave}-nenhum`}>
                          — padrão do agente —
                        </MenuItem>
                        {ativos.map((m) => (
                          <MenuItem
                            key={String(m.id)}
                            value={String(m.id)}
                            data-testid={`opcao-etapa-${etapa.chave}-${String(m.id)}`}
                          >
                            {m.nome}
                          </MenuItem>
                        ))}
                        {rotuloPreservado !== undefined && (
                          <MenuItem
                            value={valor}
                            disabled
                            data-testid={`opcao-etapa-${etapa.chave}-preservado`}
                          >
                            {rotuloPreservado}
                          </MenuItem>
                        )}
                      </Select>
                    </Stack>
                    {etapa.aceitaPrompt ? (
                      <TextField
                        label={`Prompt da etapa (${etapa.chave})`}
                        value={promptAtual}
                        onChange={(e) => alterarPromptEtapa(etapa, e.target.value)}
                        size="small"
                        fullWidth
                        multiline
                        minRows={2}
                        disabled={!podeEscrever || !temSelecao || form.jsonErro !== null}
                        placeholder={
                          temSelecao
                            ? "Prompt fixo opcional para esta etapa neste brief"
                            : "Selecione um modelo para esta etapa para poder fixar o prompt"
                        }
                        helperText="Opcional — gravado como `prompt` dentro da etapa; é lido pelo pipeline desta etapa."
                        slotProps={{ htmlInput: { "data-testid": `input-prompt-${etapa.chave}` } }}
                        sx={{ mt: 1, ml: 2, maxWidth: 720 }}
                      />
                    ) : null}
                  </Box>
                )
              })}

              <FormControlLabel
                control={
                  <Switch
                    checked={form.especialista}
                    onChange={(e) => setForm((f) => (f ? { ...f, especialista: e.target.checked } : f))}
                    data-testid="switch-modo-especialista"
                  />
                }
                label="Modo especialista (JSON cru)"
              />
              {form.especialista ? (
                <Box>
                  {form.jsonErro !== null ? (
                    <Alert severity="warning" data-testid="aviso-json-invalido" sx={{ mb: 1 }}>
                      {form.jsonErro}
                    </Alert>
                  ) : null}
                  <TextField
                    label="briefs.modeloOverrides (JSON)"
                    value={form.jsonTexto}
                    onChange={(e) => alterarJsonTexto(e.target.value)}
                    size="small"
                    fullWidth
                    multiline
                    minRows={6}
                    disabled={!podeEscrever}
                    helperText="Chaves fora das etapas (ex.: referencias) são preservadas ao editar os seletores. Vazio = sem overrides."
                    slotProps={{ htmlInput: { "data-testid": "textarea-json-especialista", spellCheck: false } }}
                  />
                </Box>
              ) : null}

              <Divider />

              {form.modo === "editar" && form.statusAtual !== null ? (
                <Typography variant="caption" color="text.secondary" data-testid="status-somente-leitura">
                  {`Status: ${STATUS_LABELS[form.statusAtual] ?? form.statusAtual} — transições somente pelo fluxo de aprovação (backend).`}
                </Typography>
              ) : null}
              <TextField
                label="Observações"
                value={form.observacoes}
                onChange={(e) => setForm((f) => (f ? { ...f, observacoes: e.target.value } : f))}
                size="small"
                fullWidth
                multiline
                minRows={2}
                slotProps={{ htmlInput: { "data-testid": "input-observacoes" } }}
              />
              <TextField
                label="Criado por"
                value={form.criadoPor}
                onChange={(e) => setForm((f) => (f ? { ...f, criadoPor: e.target.value } : f))}
                size="small"
                fullWidth
                slotProps={{ htmlInput: { "data-testid": "input-criado-por" } }}
              />
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setForm(null)} data-testid="botao-cancelar-form">
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void validarEEnviar()}
            disabled={!podeSalvarForm}
            data-testid="botao-confirmar-form"
          >
            {ocupado === "novo"
              ? "Criando…"
              : ocupado !== null && ocupado.startsWith("editar-")
                ? "Salvando…"
                : form?.modo === "editar"
                  ? "Salvar"
                  : "Criar"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Confirm: excluir (CRUD genérico). */}
      <Dialog open={modalExcluir !== null} onClose={() => setModalExcluir(null)} maxWidth="xs" fullWidth>
        <DialogTitle>Excluir brief</DialogTitle>
        <DialogContent>
          {modalExcluir && (
            <Typography variant="body2" data-testid="excluir-alvo">
              {`Remover "${modalExcluir.linhaTitulo}"? Peças e jobs vinculados a este brief podem bloquear a exclusão (integridade referencial).`}
            </Typography>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalExcluir(null)} data-testid="botao-cancelar-excluir">
            Cancelar
          </Button>
          <Button
            variant="contained"
            color="error"
            onClick={() => void confirmarExcluir()}
            disabled={ocupado !== null}
            data-testid="botao-confirmar-excluir"
          >
            {ocupado !== null && ocupado.startsWith("excluir-") ? "Excluindo…" : "Excluir"}
          </Button>
        </DialogActions>
      </Dialog>

      <Divider sx={{ my: 2 }} />
      <Typography variant="caption" color="text.secondary" data-testid="rodape-regras">
        Título, tema, objetivo e formato obrigatórios · Prazo mínimo: hoje · Overrides somente
        entre modelos ATIVOS do tipo da etapa (llm/image/video/tts) · Sem override, vale o
        default do agente · Status muda somente pelo fluxo de aprovação
      </Typography>
    </Box>
  )
}

/** Serializa o objeto de overrides para o textarea ("" quando vazio). */
function objectoParaTexto(overrides: OverridesJson): string {
  return Object.keys(overrides).length > 0 ? JSON.stringify(overrides, null, 2) : ""
}

export default BriefsScreen
