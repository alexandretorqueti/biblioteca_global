/**
 * BibliotecaScreen — tela custom `/assets` do Marketing Global
 * (macro #11, subtarefa 5 — REQ-F-033/REQ-F-034/REQ-F-035).
 *
 * Acervo faceless pesquisável:
 * - barra de facets combináveis (tags, tema, tipo/formato, campanha,
 *   intervalo de datas, agente, busca livre) → `GET /:slug/assets/busca`
 *   com `{ itens, total, page, pageSize }` (somente facets preenchidos
 *   vão na query — datas vazias viram 400 no back);
 * - grade de cartões paginada (pageSize 20, navegação anterior/próxima);
 * - "Novo asset" pelo client de criação genérico (`POST /:slug/assets`
 *   sombra do CRUD): hash repetido responde 200 com `deduplicado: true`
 *   e a UI avisa sem duplicar linha (a lista é recarregada do back);
 * - "Usar como referência" → `POST /:slug/assets/:id/referenciar` mostra o
 *   contexto (url/tema/tags/job/promptFinal) e permite anexar a um brief
 *   (`{briefId}` → `referencia.em` confirmada na UI);
 * - "Remixar" → `POST /:slug/assets/:id/remixar` com prévia da origem e da
 *   cadeia (`GET /:slug/assets/:id/cadeia`, origem→…→asset + elo "novo");
 *   o derivado chega com `assetOrigemId` e vira chip "remix de #N" na grade;
 * - "Excluir" → `DELETE /:slug/assets/:id`; em 409 o motivo legível do back
 *   ("asset de peça publicada") é exibido no próprio diálogo e a linha
 *   permanece.
 *
 * Harness: mesmos padrões de ContasScreen/AgendaScreen — `useApi` para o
 * bundle autenticado, `useAuth` para slug/perfil, listas auxiliares
 * (campanhas/agentes/briefs) pelo CRUD genérico best-effort. Escrita
 * habilitada para admin/gerente/operador (papers do back nos endpoints de
 * reuso/escrita); visualizador vê o acervo sem botões de ação.
 * Registro via `screens/registry.ts` (autodescoberta, sem tocar o core).
 */
import { useCallback, useEffect, useState } from "react"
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
  FormControl,
  InputLabel,
  Paper,
  Select,
  Stack,
  TextField,
  Typography,
} from "@mui/material"
import AddCircleOutlineRoundedIcon from "@mui/icons-material/AddCircleOutlineRounded"
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded"
import type { CustomScreenComponent } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-biblioteca"

const SLUG = "marketingglobal"

/** pageSize da grade — o back aceita até 100; 20 mantém a grade legível. */
const PAGINA_TAM = 20

/** Perfis com escrita no acervo (reuso/escrita: admin, gerente, operador). */
const PERFIS_ESCRITA = ["admin", "gerente", "operador"]

// ---------------------------------------------------------------------------
// Tipos (linhas camelCase do contrato assets — espelho assets.service.ts)
// ---------------------------------------------------------------------------

interface AssetRow {
  id: number
  tipo: string | null
  url: string
  hash: string | null
  tags: string[] | null
  origem: string | null
  jobId: number | null
  pecaOrigemId: number | null
  agenteId: number | null
  tema: string | null
  campanhaId: number | null
  assetOrigemId: number | null
  criadoEm: string | null
}

interface PaginaAssets {
  itens?: AssetRow[]
  total?: number
  page?: number
  pageSize?: number
}

/** Resposta do POST /:slug/assets — asset + flag de dedup. */
interface AssetCriado extends AssetRow {
  deduplicado?: boolean
}

/** Resposta do POST /:slug/assets/:id/referenciar. */
interface ContextoReuso {
  assetId: number
  url: string
  tipo: string | null
  tema: string | null
  tags: string[] | null
  campanhaId: number | null
  jobId: number | null
  promptFinal: string | null
  briefId: number | null
  referencia: { assetId: number; em: string } | null
}

interface EloCadeia {
  id: number
  url: string
  tipo: string | null
  jobId: number | null
  pecaOrigemId: number | null
  assetOrigemId: number | null
  criadoEm: string | null
}

/** Resposta do GET /:slug/assets/:id/cadeia (ordem origem→…→asset). */
interface ResultadoCadeia {
  itens?: EloCadeia[]
  total?: number
  ciclo?: boolean
  truncada?: boolean
  teto?: number
}

interface PaginacaoGenerica<T> {
  items?: T[]
}

interface CampanhaOpcao {
  id: number
  nome: string | null
}

interface AgenteOpcao {
  id: number
  nome: string | null
}

interface BriefOpcao {
  id: number
  titulo?: string | null
  nome?: string | null
  objetivo?: string | null
}

// ---------------------------------------------------------------------------
// Vocabulário de exibição (espelho dos enums do config.ts / schema.ts)
// ---------------------------------------------------------------------------

const TIPOS_ASSET: Array<{ value: string; label: string }> = [
  { value: "imagem", label: "Imagem" },
  { value: "video", label: "Vídeo" },
  { value: "audio", label: "Áudio" },
  { value: "roteiro", label: "Roteiro" },
  { value: "slide_html", label: "Slide HTML" },
  { value: "outro", label: "Outro" },
]

const ORIGENS_ASSET: Array<{ value: string; label: string }> = [
  { value: "job", label: "Job" },
  { value: "upload", label: "Upload" },
]

function rotuloTipo(tipo: string | null): string {
  if (!tipo) return "sem tipo"
  return TIPOS_ASSET.find((t) => t.value === tipo)?.label ?? tipo
}

function dataCurta(valor: string | null): string {
  if (!valor) return "—"
  const d = new Date(valor)
  if (Number.isNaN(d.getTime())) return valor
  return d.toLocaleDateString("pt-BR")
}

/** Mensagem legível de erro da API (details.motivo tem prioridade, como nas telas irmãs). */
function textoDoErro(erro: unknown): string {
  if (erro && typeof erro === "object") {
    const bruto = erro as { message?: unknown; details?: unknown; status?: unknown }
    const d = bruto.details
    if (d && typeof d === "object") {
      const motivo = (d as { motivo?: unknown }).motivo
      if (typeof motivo === "string" && motivo.trim().length > 0) return motivo.trim()
    }
    if (typeof bruto.message === "string" && bruto.message.trim().length > 0) {
      return bruto.message.trim()
    }
    if (bruto.status === 403) return "Sem permissão para o acervo deste projeto (403)."
  }
  return "Erro inesperado ao falar com a API."
}

interface Feedback {
  tipo: "ok" | "erro" | "info"
  titulo: string
}

// ---------------------------------------------------------------------------
// Facets e estados de modal
// ---------------------------------------------------------------------------

interface Facetas {
  tags: string
  tema: string
  tipo: string
  campanhaId: string
  inicio: string
  fim: string
  agenteId: string
  search: string
}

const FACETAS_VAZIAS: Facetas = {
  tags: "",
  tema: "",
  tipo: "",
  campanhaId: "",
  inicio: "",
  fim: "",
  agenteId: "",
  search: "",
}

interface ModalNovoState {
  tipo: string
  url: string
  hash: string
  tags: string
  origem: string
  tema: string
  campanhaId: string
}

const MODAL_NOVO_INICIAL: ModalNovoState = {
  tipo: "imagem",
  url: "",
  hash: "",
  tags: "",
  origem: "upload",
  tema: "",
  campanhaId: "",
}

interface ModalReferenciaState {
  assetId: number
  carregando: boolean
  contexto: ContextoReuso | null
  erro: string | null
  /** briefId selecionado para anexar (string "" = nenhum). */
  briefId: string
  anexando: boolean
}

interface ModalRemixState {
  assetId: number
  origem: AssetRow
  carregandoCadeia: boolean
  cadeia: ResultadoCadeia | null
  url: string
  tema: string
  tags: string
  campanhaId: string
  pecaOrigemId: string
  erro: string | null
  salvando: boolean
}

interface ModalExcluirState {
  assetId: number
  url: string
  erroBloqueio: string | null
  confirmando: boolean
}

// ---------------------------------------------------------------------------
// Cartão de asset
// ---------------------------------------------------------------------------

interface CartaoAssetProps {
  asset: AssetRow
  podeEscrever: boolean
  ocupado: boolean
  onReferenciar: (asset: AssetRow) => void
  onRemixar: (asset: AssetRow) => void
  onExcluir: (asset: AssetRow) => void
}

function CartaoAsset({ asset, podeEscrever, ocupado, onReferenciar, onRemixar, onExcluir }: CartaoAssetProps) {
  return (
    <Paper variant="outlined" data-testid={`cartao-asset-${String(asset.id)}`} sx={{ p: 1.5, display: "flex", flexDirection: "column", gap: 0.75 }}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
        <Typography variant="caption" color="text.secondary" data-testid={`id-asset-${String(asset.id)}`}>
          #{String(asset.id)} · {dataCurta(asset.criadoEm)}
        </Typography>
        <Chip
          size="small"
          label={rotuloTipo(asset.tipo)}
          variant="outlined"
          data-testid={`tipo-asset-${String(asset.id)}`}
          sx={{ height: 22, fontWeight: 700 }}
        />
      </Stack>
      <Typography
        variant="body2"
        sx={{ fontWeight: 600, wordBreak: "break-all" }}
        data-testid={`url-asset-${String(asset.id)}`}
      >
        {asset.url}
      </Typography>
      <Stack direction="row" spacing={0.75} sx={{ flexWrap: "wrap", gap: 0.5 }} alignItems="center">
        {asset.tema ? (
          <Chip size="small" label={asset.tema} data-testid={`tema-asset-${String(asset.id)}`} sx={{ height: 20, fontSize: 11 }} />
        ) : null}
        {(asset.tags ?? []).map((tag) => (
          <Chip
            key={tag}
            size="small"
            variant="outlined"
            label={`#${tag}`}
            data-testid={`tag-asset-${String(asset.id)}-${tag}`}
            sx={{ height: 20, fontSize: 11 }}
          />
        ))}
        {asset.assetOrigemId !== null && asset.assetOrigemId !== undefined ? (
          <Chip
            size="small"
            color="primary"
            label={`remix de #${String(asset.assetOrigemId)}`}
            data-testid={`remix-de-${String(asset.id)}`}
            sx={{ height: 20, fontSize: 11 }}
          />
        ) : null}
      </Stack>
      <Typography variant="caption" color="text.secondary" data-testid={`meta-asset-${String(asset.id)}`}>
        {asset.origem ?? "—"}
        {asset.jobId !== null && asset.jobId !== undefined ? ` · job #${String(asset.jobId)}` : ""}
        {asset.campanhaId !== null && asset.campanhaId !== undefined ? ` · campanha #${String(asset.campanhaId)}` : ""}
        {asset.hash ? ` · hash ${asset.hash.slice(0, 8)}…` : ""}
      </Typography>
      <Divider />
      <Stack direction="row" spacing={1} sx={{ mt: 0.25, flexWrap: "wrap", gap: 0.75 }}>
        <Button
          size="small"
          variant="outlined"
          disabled={!podeEscrever || ocupado}
          onClick={() => onReferenciar(asset)}
          data-testid={`botao-referencia-${String(asset.id)}`}
          sx={{ minHeight: 40 }}
        >
          Usar como referência
        </Button>
        <Button
          size="small"
          variant="outlined"
          disabled={!podeEscrever || ocupado}
          onClick={() => onRemixar(asset)}
          data-testid={`botao-remixar-${String(asset.id)}`}
          sx={{ minHeight: 40 }}
        >
          Remixar
        </Button>
        <Button
          size="small"
          color="error"
          variant="outlined"
          disabled={!podeEscrever || ocupado}
          onClick={() => onExcluir(asset)}
          data-testid={`botao-excluir-${String(asset.id)}`}
          sx={{ minHeight: 40 }}
        >
          Excluir
        </Button>
      </Stack>
    </Paper>
  )
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

const BibliotecaScreen: CustomScreenComponent = function BibliotecaScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`
  const podeEscrever = PERFIS_ESCRITA.includes(auth?.projeto?.perfil ?? "")

  // Facets em edição (draft) e a consulta aplicada (dispara o fetch).
  const [facetas, setFacetas] = useState<Facetas>(FACETAS_VAZIAS)
  const [consulta, setConsulta] = useState<Facetas>(FACETAS_VAZIAS)
  const [pagina, setPagina] = useState(1)

  const [itens, setItens] = useState<AssetRow[]>([])
  const [total, setTotal] = useState(0)
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  /** Aviso dedicado de dedup (hash já existia — nada foi criado). */
  const [avisoDedup, setAvisoDedup] = useState<string | null>(null)
  /** "novo" | "referencia-<id>" | "remix-<id>" | "excluir-<id>". */
  const [ocupado, setOcupado] = useState<string | null>(null)

  const [campanhas, setCampanhas] = useState<CampanhaOpcao[]>([])
  const [agentes, setAgentes] = useState<AgenteOpcao[]>([])
  const [briefs, setBriefs] = useState<BriefOpcao[]>([])

  const [modalNovo, setModalNovo] = useState<ModalNovoState | null>(null)
  const [modalReferencia, setModalReferencia] = useState<ModalReferenciaState | null>(null)
  const [modalRemix, setModalRemix] = useState<ModalRemixState | null>(null)
  const [modalExcluir, setModalExcluir] = useState<ModalExcluirState | null>(null)

  // ---- Carga da grade (busca facetada paginada)

  const carregar = useCallback(async () => {
    if (!bundle) {
      setCarregando(false)
      setErroCarga("Sessão indisponível — faça login para ver o acervo.")
      return
    }
    setCarregando(true)
    setErroCarga(null)
    try {
      // Somente facets preenchidos: datas/campanha vazias viram 400 no back.
      const query: Record<string, string> = {
        page: String(pagina),
        pageSize: String(PAGINA_TAM),
      }
      if (consulta.tags.trim()) query.tags = consulta.tags.trim()
      if (consulta.tema.trim()) query.tema = consulta.tema.trim()
      if (consulta.tipo.trim()) query.tipo = consulta.tipo.trim()
      if (consulta.campanhaId.trim()) query.campanhaId = consulta.campanhaId.trim()
      if (consulta.inicio.trim()) query.inicio = consulta.inicio.trim()
      if (consulta.fim.trim()) query.fim = consulta.fim.trim()
      if (consulta.agenteId.trim()) query.agenteId = consulta.agenteId.trim()
      if (consulta.search.trim()) query.search = consulta.search.trim()

      const resposta = await bundle.http.request<PaginaAssets>(
        "GET",
        `${prefixo}/assets/busca`,
        { query, auth: "access" },
      )
      const lote = resposta?.itens ?? []
      setItens(lote)
      setTotal(typeof resposta?.total === "number" ? resposta.total : lote.length)
    } catch (erro) {
      setErroCarga(textoDoErro(erro))
      setItens([])
      setTotal(0)
    } finally {
      setCarregando(false)
    }
  }, [bundle, prefixo, consulta, pagina])

  useEffect(() => {
    void carregar()
  }, [carregar])

  // ---- Listas auxiliares dos facets (campanhas/agentes) — best-effort

  useEffect(() => {
    if (!bundle) return
    let vivo = true
    void (async () => {
      try {
        const r = await bundle.http.request<PaginacaoGenerica<CampanhaOpcao>>(
          "GET",
          `${prefixo}/campanhas`,
          { query: { page: 1, pageSize: PAGINA_TAM }, auth: "access" },
        )
        if (vivo) setCampanhas(r?.items ?? [])
      } catch {
        /* facet degrada para "Todas" — a busca continua utilizável */
      }
    })()
    void (async () => {
      try {
        const r = await bundle.http.request<PaginacaoGenerica<AgenteOpcao>>(
          "GET",
          `${prefixo}/agentes_config`,
          { query: { page: 1, pageSize: PAGINA_TAM }, auth: "access" },
        )
        if (vivo) setAgentes(r?.items ?? [])
      } catch {
        /* idem */
      }
    })()
    return () => {
      vivo = false
    }
  }, [bundle, prefixo])

  // ---- Facets

  const setFacet = useCallback((campo: keyof Facetas, valor: string) => {
    setFacetas((f) => (f ? { ...f, [campo]: valor } : f))
  }, [])

  const aplicarBusca = useCallback(() => {
    setAvisoDedup(null)
    setConsulta({ ...facetas })
    setPagina(1)
  }, [facetas])

  const limparFacets = useCallback(() => {
    setFacetas(FACETAS_VAZIAS)
    setConsulta(FACETAS_VAZIAS)
    setAvisoDedup(null)
    setPagina(1)
  }, [])

  const totalPaginas = Math.max(1, Math.ceil(total / PAGINA_TAM))

  // ---- Novo asset (client de criação genérico — POST /:slug/assets)

  const criarAsset = useCallback(async () => {
    if (!bundle || !modalNovo || ocupado !== null) return
    const url = modalNovo.url.trim()
    if (url.length === 0) return
    setOcupado("novo")
    setFeedback(null)
    setAvisoDedup(null)
    try {
      const corpo: Record<string, unknown> = { url }
      if (modalNovo.tipo.trim()) corpo.tipo = modalNovo.tipo.trim()
      if (modalNovo.hash.trim()) corpo.hash = modalNovo.hash.trim()
      if (modalNovo.origem.trim()) corpo.origem = modalNovo.origem.trim()
      if (modalNovo.tema.trim()) corpo.tema = modalNovo.tema.trim()
      const tags = modalNovo.tags
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
      if (tags.length > 0) corpo.tags = tags
      const campanhaNum = Number(modalNovo.campanhaId)
      if (modalNovo.campanhaId.trim() && Number.isInteger(campanhaNum) && campanhaNum >= 1) {
        corpo.campanhaId = campanhaNum
      }
      const criado = await bundle.http.request<AssetCriado>(
        "POST",
        `${prefixo}/assets`,
        { body: corpo, auth: "access" },
      )
      setModalNovo(null)
      if (criado?.deduplicado === true) {
        setAvisoDedup(
          `Asset já existia no acervo (hash duplicado) — nenhum registro novo foi criado (mostrando #${String(criado.id)}).`,
        )
      } else {
        setFeedback({ tipo: "ok", titulo: `Asset #${String(criado?.id ?? "?")} criado no acervo.` })
      }
      await carregar()
    } catch (erro) {
      setFeedback({ tipo: "erro", titulo: `Não foi possível criar o asset: ${textoDoErro(erro)}` })
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregar, modalNovo, ocupado, prefixo])

  // ---- Usar como referência (POST referenciar; anexar a brief é o mesmo POST com briefId)

  const abrirReferencia = useCallback(
    async (asset: AssetRow) => {
      if (!bundle) return
      setFeedback(null)
      setModalReferencia({ assetId: asset.id, carregando: true, contexto: null, erro: null, briefId: "", anexando: false })
      try {
        const contexto = await bundle.http.request<ContextoReuso>(
          "POST",
          `${prefixo}/assets/${String(asset.id)}/referenciar`,
          { body: {}, auth: "access" },
        )
        setModalReferencia((m) => (m && m.assetId === asset.id ? { ...m, carregando: false, contexto } : m))
      } catch (erro) {
        setModalReferencia((m) =>
          m && m.assetId === asset.id
            ? { ...m, carregando: false, erro: textoDoErro(erro) }
            : m,
        )
      }
      // Lista de briefs para o anexo — best-effort, aberta junto do modal.
      try {
        const r = await bundle.http.request<PaginacaoGenerica<BriefOpcao>>(
          "GET",
          `${prefixo}/briefs`,
          { query: { page: 1, pageSize: PAGINA_TAM }, auth: "access" },
        )
        setBriefs(r?.items ?? [])
      } catch {
        /* sem briefs listáveis — anexo fica indisponível, contexto continua visível */
      }
    },
    [bundle, prefixo],
  )

  const anexarReferencia = useCallback(async () => {
    if (!bundle || !modalReferencia || modalReferencia.contexto === null) return
    const briefNum = Number(modalReferencia.briefId)
    if (!modalReferencia.briefId.trim() || !Number.isInteger(briefNum) || briefNum < 1) return
    const { assetId } = modalReferencia
    setModalReferencia((m) => (m ? { ...m, anexando: true, erro: null } : m))
    setOcupado(`referencia-${String(assetId)}`)
    try {
      const resposta = await bundle.http.request<ContextoReuso>(
        "POST",
        `${prefixo}/assets/${String(assetId)}/referenciar`,
        { body: { briefId: briefNum }, auth: "access" },
      )
      setModalReferencia((m) =>
        m && m.assetId === assetId ? { ...m, contexto: resposta, anexando: false } : m,
      )
      const em = resposta?.referencia?.em
      setFeedback({
        tipo: "ok",
        titulo:
          typeof em === "string" && em.trim().length > 0
            ? `Referência do asset #${String(assetId)} anexada ao brief #${String(briefNum)} (${em}).`
            : `Referência do asset #${String(assetId)} anexada ao brief #${String(briefNum)}.`,
      })
    } catch (erro) {
      setModalReferencia((m) =>
        m && m.assetId === assetId ? { ...m, anexando: false, erro: textoDoErro(erro) } : m,
      )
    } finally {
      setOcupado(null)
    }
  }, [bundle, modalReferencia, prefixo])

  // ---- Remixar (cadeia da origem + POST remixar → derivado com assetOrigemId)

  const abrirRemix = useCallback(
    async (asset: AssetRow) => {
      if (!bundle) return
      setFeedback(null)
      const inicial: ModalRemixState = {
        assetId: asset.id,
        origem: asset,
        carregandoCadeia: true,
        cadeia: null,
        url: asset.url,
        tema: asset.tema ?? "",
        tags: (asset.tags ?? []).join(","),
        campanhaId: asset.campanhaId !== null && asset.campanhaId !== undefined ? String(asset.campanhaId) : "",
        pecaOrigemId: "",
        erro: null,
        salvando: false,
      }
      setModalRemix(inicial)
      try {
        const cadeia = await bundle.http.request<ResultadoCadeia>(
          "GET",
          `${prefixo}/assets/${String(asset.id)}/cadeia`,
          { auth: "access" },
        )
        setModalRemix((m) => (m && m.assetId === asset.id ? { ...m, carregandoCadeia: false, cadeia } : m))
      } catch (erro) {
        setModalRemix((m) =>
          m && m.assetId === asset.id
            ? { ...m, carregandoCadeia: false, erro: `Cadeia indisponível: ${textoDoErro(erro)}` }
            : m,
        )
      }
    },
    [bundle, prefixo],
  )

  const confirmarRemix = useCallback(async () => {
    if (!bundle || !modalRemix || modalRemix.salvando || ocupado !== null) return
    const url = modalRemix.url.trim()
    if (url.length === 0) return
    const { assetId } = modalRemix
    setOcupado(`remix-${String(assetId)}`)
    setModalRemix((m) => (m ? { ...m, salvando: true } : m))
    try {
      const corpo: Record<string, unknown> = { url }
      if (modalRemix.tema.trim()) corpo.tema = modalRemix.tema.trim()
      const tags = modalRemix.tags
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
      if (tags.length > 0) corpo.tags = tags
      const campanhaNum = Number(modalRemix.campanhaId)
      if (modalRemix.campanhaId.trim() && Number.isInteger(campanhaNum) && campanhaNum >= 1) {
        corpo.campanhaId = campanhaNum
      }
      const pecaNum = Number(modalRemix.pecaOrigemId)
      if (modalRemix.pecaOrigemId.trim() && Number.isInteger(pecaNum) && pecaNum >= 1) {
        corpo.pecaOrigemId = pecaNum
      }
      const novo = await bundle.http.request<AssetRow>(
        "POST",
        `${prefixo}/assets/${String(assetId)}/remixar`,
        { body: corpo, auth: "access" },
      )
      setModalRemix(null)
      const origemLabel = modalRemix.cadeia?.itens?.length
        ? modalRemix.cadeia.itens.map((e) => `#${String(e.id)}`).join(" → ")
        : `#${String(assetId)}`
      setFeedback({
        tipo: "ok",
        titulo: `Remix criado: asset #${String(novo?.id ?? "?")} derivado de #${String(assetId)} (cadeia ${origemLabel} → #${String(novo?.id ?? "?")}).`,
      })
      await carregar()
    } catch (erro) {
      setModalRemix((m) => (m ? { ...m, salvando: false, erro: textoDoErro(erro) } : m))
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregar, modalRemix, ocupado, prefixo])

  // ---- Excluir (409 → motivo "asset de peça publicada" no próprio diálogo)

  const abrirExcluir = useCallback((asset: AssetRow) => {
    setFeedback(null)
    setModalExcluir({ assetId: asset.id, url: asset.url, erroBloqueio: null, confirmando: false })
  }, [])

  const confirmarExcluir = useCallback(async () => {
    if (!bundle || !modalExcluir || modalExcluir.confirmando || ocupado !== null) return
    const { assetId } = modalExcluir
    setOcupado(`excluir-${String(assetId)}`)
    setModalExcluir((m) => (m ? { ...m, confirmando: true } : m))
    try {
      await bundle.http.request<unknown>(
        "DELETE",
        `${prefixo}/assets/${String(assetId)}`,
        { auth: "access" },
      )
      setModalExcluir(null)
      setFeedback({ tipo: "ok", titulo: `Asset #${String(assetId)} removido do acervo.` })
      await carregar()
    } catch (erro) {
      const status = (erro as { status?: unknown })?.status
      const motivo = textoDoErro(erro)
      if (status === 409) {
        // Bloqueio estrutural: o diálogo fica aberto e mostra o motivo do back.
        setModalExcluir((m) => (m ? { ...m, confirmando: false, erroBloqueio: motivo } : m))
      } else {
        setModalExcluir(null)
        setFeedback({ tipo: "erro", titulo: `Não foi possível excluir: ${motivo}` })
      }
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregar, modalExcluir, ocupado, prefixo])

  // ---- Render

  return (
    <Box data-testid="tela-biblioteca" sx={{ p: 1 }}>
      {/* Cabeçalho com total e ações global */}
      <Stack
        direction={{ xs: "column", sm: "row" }}
        alignItems={{ xs: "stretch", sm: "center" }}
        justifyContent="space-between"
        spacing={1}
        sx={{ mb: 1.5 }}
      >
        <Box>
          <Typography variant="h5" sx={{ fontWeight: 800 }}>
            Biblioteca de assets
          </Typography>
          <Typography variant="body2" color="text.secondary" data-testid="total-resultados">
            {carregando ? "Carregando acervo…" : `${String(total)} asset(s) no acervo`}
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} alignItems="center">
          <Button
            size="small"
            variant="outlined"
            startIcon={<RefreshRoundedIcon />}
            onClick={() => void carregar()}
            disabled={carregando}
            data-testid="botao-atualizar"
            sx={{ minHeight: 40 }}
          >
            Atualizar
          </Button>
          <Button
            size="small"
            variant="contained"
            startIcon={<AddCircleOutlineRoundedIcon />}
            onClick={() => {
              setFeedback(null)
              setAvisoDedup(null)
              setModalNovo({ ...MODAL_NOVO_INICIAL })
            }}
            disabled={!podeEscrever}
            data-testid="botao-novo-asset"
            sx={{ minHeight: 40 }}
          >
            Novo asset
          </Button>
        </Stack>
      </Stack>

      {!podeEscrever ? (
        <Alert severity="info" data-testid="aviso-somente-leitura" sx={{ mb: 1.5 }}>
          Seu perfil consulta o acervo; criar, referenciar, remixar e excluir exigem admin, gerente
          ou operador.
        </Alert>
      ) : null}

      {feedback ? (
        <Alert
          severity={feedback.tipo === "ok" ? "success" : feedback.tipo === "erro" ? "error" : "info"}
          data-testid="feedback-acao"
          onClose={() => setFeedback(null)}
          sx={{ mb: 1.5 }}
        >
          {feedback.titulo}
        </Alert>
      ) : null}

      {avisoDedup ? (
        <Alert severity="warning" data-testid="aviso-dedup" onClose={() => setAvisoDedup(null)} sx={{ mb: 1.5 }}>
          {avisoDedup}
        </Alert>
      ) : null}

      {/* Barra de facets — combináveis em AND; vazios não vão na query */}
      <Paper variant="outlined" data-testid="barra-facets" sx={{ p: 1.5, mb: 1.5 }}>
        <Stack direction={{ xs: "column", md: "row" }} spacing={1.25} alignItems={{ xs: "stretch", md: "flex-end" }} sx={{ flexWrap: "wrap", gap: 1 }}>
          <TextField
            label="Tags"
            size="small"
            value={facetas.tags}
            onChange={(e) => setFacet("tags", e.target.value)}
            placeholder="tutorial,faceless (E)"
            slotProps={{ htmlInput: { "data-testid": "facet-tags" } }}
            sx={{ minWidth: 180 }}
          />
          <TextField
            label="Tema"
            size="small"
            value={facetas.tema}
            onChange={(e) => setFacet("tema", e.target.value)}
            placeholder="contém texto"
            slotProps={{ htmlInput: { "data-testid": "facet-tema" } }}
            sx={{ minWidth: 160 }}
          />
          <FormControl size="small" sx={{ minWidth: 150 }}>
            <InputLabel>Tipo</InputLabel>
            <Select
              native
              label="Tipo"
              value={facetas.tipo}
              onChange={(e) => setFacet("tipo", e.target.value)}
              inputProps={{ "data-testid": "facet-tipo" }}
            >
              <option value="">Todos</option>
              {TIPOS_ASSET.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </Select>
          </FormControl>
          <FormControl size="small" sx={{ minWidth: 160 }}>
            <InputLabel>Campanha</InputLabel>
            <Select
              native
              label="Campanha"
              value={facetas.campanhaId}
              onChange={(e) => setFacet("campanhaId", e.target.value)}
              inputProps={{ "data-testid": "facet-campanha" }}
            >
              <option value="">Todas</option>
              {campanhas.map((c) => (
                <option key={String(c.id)} value={String(c.id)}>
                  {c.nome ?? `#${String(c.id)}`}
                </option>
              ))}
            </Select>
          </FormControl>
          <FormControl size="small" sx={{ minWidth: 150 }}>
            <InputLabel>Agente</InputLabel>
            <Select
              native
              label="Agente"
              value={facetas.agenteId}
              onChange={(e) => setFacet("agenteId", e.target.value)}
              inputProps={{ "data-testid": "facet-agente" }}
            >
              <option value="">Todos</option>
              {agentes.map((a) => (
                <option key={String(a.id)} value={String(a.id)}>
                  {a.nome ?? `#${String(a.id)}`}
                </option>
              ))}
            </Select>
          </FormControl>
          <TextField
            label="De"
            type="date"
            size="small"
            value={facetas.inicio}
            onChange={(e) => setFacet("inicio", e.target.value)}
            slotProps={{ htmlInput: { "data-testid": "facet-inicio" } }}
            InputLabelProps={{ shrink: true }}
          />
          <TextField
            label="Até"
            type="date"
            size="small"
            value={facetas.fim}
            onChange={(e) => setFacet("fim", e.target.value)}
            slotProps={{ htmlInput: { "data-testid": "facet-fim" } }}
            InputLabelProps={{ shrink: true }}
          />
          <TextField
            label="Busca livre"
            size="small"
            value={facetas.search}
            onChange={(e) => setFacet("search", e.target.value)}
            placeholder="url, tema ou tag"
            slotProps={{ htmlInput: { "data-testid": "facet-search" } }}
            sx={{ minWidth: 180 }}
          />
          <Stack direction="row" spacing={1}>
            <Button
              variant="contained"
              onClick={aplicarBusca}
              disabled={carregando}
              data-testid="botao-buscar"
              sx={{ minHeight: 40 }}
            >
              Buscar
            </Button>
            <Button variant="outlined" onClick={limparFacets} data-testid="botao-limpar-facets" sx={{ minHeight: 40 }}>
              Limpar
            </Button>
          </Stack>
        </Stack>
      </Paper>

      {/* Estado de carga/erro */}
      {carregando ? (
        <Stack direction="row" spacing={1} alignItems="center" data-testid="carregando-biblioteca" sx={{ py: 2 }}>
          <CircularProgress size={18} />
          <Typography variant="body2" color="text.secondary">
            Consultando acervo…
          </Typography>
        </Stack>
      ) : null}

      {!carregando && erroCarga ? (
        <Alert severity="error" data-testid="erro-carga" sx={{ mb: 1.5 }}>
          {erroCarga}
        </Alert>
      ) : null}

      {/* Grade de resultados */}
      {!carregando && !erroCarga && itens.length === 0 ? (
        <Paper variant="outlined" data-testid="vazio-biblioteca" sx={{ p: 3 }}>
          <Typography variant="subtitle2" fontWeight={700}>
            Nenhum asset encontrado
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Ajuste os facets (ou limpe a busca) — o acervo cresce a cada job aprovado.
          </Typography>
        </Paper>
      ) : null}

      {!carregando && !erroCarga && itens.length > 0 ? (
        <Box
          data-testid="grade-assets"
          sx={{
            display: "grid",
            gridTemplateColumns: { xs: "1fr", sm: "repeat(auto-fill, minmax(340px, 1fr))" },
            gap: 1.5,
          }}
        >
          {itens.map((asset) => (
            <CartaoAsset
              key={String(asset.id)}
              asset={asset}
              podeEscrever={podeEscrever}
              ocupado={ocupado !== null}
              onReferenciar={(a) => void abrirReferencia(a)}
              onRemixar={(a) => void abrirRemix(a)}
              onExcluir={abrirExcluir}
            />
          ))}
        </Box>
      ) : null}

      {/* Paginação */}
      {!carregando && !erroCarga ? (
        <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1.5 }} data-testid="paginacao-biblioteca">
          <Button
            size="small"
            variant="outlined"
            disabled={pagina <= 1}
            onClick={() => setPagina((p) => Math.max(1, p - 1))}
            data-testid="botao-pagina-anterior"
            sx={{ minHeight: 40 }}
          >
            ← Anterior
          </Button>
          <Typography variant="body2" data-testid="pagina-atual">
            Página {String(pagina)} de {String(totalPaginas)}
          </Typography>
          <Button
            size="small"
            variant="outlined"
            disabled={pagina >= totalPaginas}
            onClick={() => setPagina((p) => Math.min(totalPaginas, p + 1))}
            data-testid="botao-pagina-proxima"
            sx={{ minHeight: 40 }}
          >
            Próxima →
          </Button>
        </Stack>
      ) : null}

      {/* Modal: Novo asset — client genérico; dedup volta 200 + deduplicado:true */}
      <Dialog open={modalNovo !== null} onClose={() => setModalNovo(null)} maxWidth="sm" fullWidth>
        <DialogTitle>Novo asset</DialogTitle>
        <DialogContent>
          {modalNovo && (
            <Stack spacing={2} sx={{ mt: 0.5 }}>
              <Box>
                <Typography variant="body2" fontWeight={700} sx={{ mb: 0.5 }}>
                  Tipo
                </Typography>
                <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 0.75 }} data-testid="seletor-tipo-novo">
                  {TIPOS_ASSET.map((t) => {
                    const ativo = modalNovo.tipo === t.value
                    return (
                      <Chip
                        key={t.value}
                        label={t.label}
                        color={ativo ? "primary" : "default"}
                        variant={ativo ? "filled" : "outlined"}
                        onClick={() => setModalNovo((n) => (n ? { ...n, tipo: t.value } : n))}
                        data-testid={`novo-chip-tipo-${t.value}`}
                      />
                    )
                  })}
                </Stack>
              </Box>
              <TextField
                label="URL"
                value={modalNovo.url}
                onChange={(e) => setModalNovo((n) => (n ? { ...n, url: e.target.value } : n))}
                size="small"
                fullWidth
                placeholder="https://…/asset.mp4"
                slotProps={{ htmlInput: { "data-testid": "input-novo-url" } }}
              />
              <TextField
                label="Hash (SHA-256)"
                value={modalNovo.hash}
                onChange={(e) => setModalNovo((n) => (n ? { ...n, hash: e.target.value } : n))}
                size="small"
                fullWidth
                helperText="Opcional — 64 hex. Hash repetido não duplica: o servidor devolve o asset existente (dedup)."
                slotProps={{ htmlInput: { "data-testid": "input-novo-hash" } }}
              />
              <TextField
                label="Tags"
                value={modalNovo.tags}
                onChange={(e) => setModalNovo((n) => (n ? { ...n, tags: e.target.value } : n))}
                size="small"
                fullWidth
                placeholder="tutorial,faceless"
                helperText="Separe por vírgula"
                slotProps={{ htmlInput: { "data-testid": "input-novo-tags" } }}
              />
              <Box>
                <Typography variant="body2" fontWeight={700} sx={{ mb: 0.5 }}>
                  Origem
                </Typography>
                <Stack direction="row" spacing={1} sx={{ gap: 0.75 }} data-testid="seletor-origem-novo">
                  {ORIGENS_ASSET.map((o) => {
                    const ativo = modalNovo.origem === o.value
                    return (
                      <Chip
                        key={o.value}
                        label={o.label}
                        color={ativo ? "primary" : "default"}
                        variant={ativo ? "filled" : "outlined"}
                        onClick={() => setModalNovo((n) => (n ? { ...n, origem: o.value } : n))}
                        data-testid={`novo-chip-origem-${o.value}`}
                      />
                    )
                  })}
                </Stack>
              </Box>
              <TextField
                label="Tema"
                value={modalNovo.tema}
                onChange={(e) => setModalNovo((n) => (n ? { ...n, tema: e.target.value } : n))}
                size="small"
                fullWidth
                slotProps={{ htmlInput: { "data-testid": "input-novo-tema" } }}
              />
              <TextField
                label="Campanha (id)"
                value={modalNovo.campanhaId}
                onChange={(e) => setModalNovo((n) => (n ? { ...n, campanhaId: e.target.value } : n))}
                size="small"
                slotProps={{ htmlInput: { "data-testid": "input-novo-campanha" } }}
              />
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalNovo(null)} data-testid="botao-cancelar-novo">
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void criarAsset()}
            disabled={ocupado === "novo" || (modalNovo?.url.trim().length ?? 0) === 0}
            data-testid="botao-confirmar-novo"
          >
            {ocupado === "novo" ? "Criando…" : "Criar"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Modal: Usar como referência — contexto + anexo a brief */}
      <Dialog
        open={modalReferencia !== null}
        onClose={() => setModalReferencia(null)}
        maxWidth="md"
        fullWidth
      >
        <DialogTitle>Usar como referência — asset #{String(modalReferencia?.assetId ?? "")}</DialogTitle>
        <DialogContent>
          {modalReferencia?.carregando ? (
            <Stack direction="row" spacing={1} alignItems="center" sx={{ py: 2 }} data-testid="carregando-referencia">
              <CircularProgress size={16} />
              <Typography variant="body2" color="text.secondary">
                Montando contexto de reuso…
              </Typography>
            </Stack>
          ) : null}
          {modalReferencia?.erro && !modalReferencia.carregando ? (
            <Alert severity="error" data-testid="erro-referencia" sx={{ mt: 1 }}>
              {modalReferencia.erro}
            </Alert>
          ) : null}
          {modalReferencia?.contexto ? (
            <Box data-testid="contexto-referencia" sx={{ mt: 1 }}>
              <Typography variant="body2" sx={{ wordBreak: "break-all" }} data-testid="referencia-url">
                <strong>URL:</strong> {modalReferencia.contexto.url}
              </Typography>
              <Typography variant="body2" color="text.secondary" data-testid="referencia-tipo">
                Tipo: {rotuloTipo(modalReferencia.contexto.tipo)}
                {modalReferencia.contexto.jobId !== null ? ` · job #${String(modalReferencia.contexto.jobId)}` : ""}
                {modalReferencia.contexto.campanhaId !== null
                  ? ` · campanha #${String(modalReferencia.contexto.campanhaId)}`
                  : ""}
              </Typography>
              {modalReferencia.contexto.tema ? (
                <Typography variant="body2" color="text.secondary" data-testid="referencia-tema">
                  Tema: {modalReferencia.contexto.tema}
                </Typography>
              ) : null}
              {(modalReferencia.contexto.tags ?? []).length > 0 ? (
                <Stack direction="row" spacing={0.5} sx={{ flexWrap: "wrap", gap: 0.5, mt: 0.5 }}>
                  {(modalReferencia.contexto.tags ?? []).map((tag) => (
                    <Chip key={tag} size="small" variant="outlined" label={`#${tag}`} />
                  ))}
                </Stack>
              ) : null}
              <Paper variant="outlined" data-testid="prompt-final-referencia" sx={{ p: 1, mt: 1, bgcolor: "action.hover" }}>
                <Typography variant="caption" color="text.secondary">
                  Prompt final de origem
                </Typography>
                <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                  {modalReferencia.contexto.promptFinal ?? "— (asset sem prompt registrado)"}
                </Typography>
              </Paper>
              <Stack direction={{ xs: "column", sm: "row" }} spacing={1} alignItems={{ xs: "stretch", sm: "flex-end" }} sx={{ mt: 1.5 }}>
                <FormControl size="small">
                  <InputLabel>Anexar ao brief</InputLabel>
                  <Select
                    native
                    label="Anexar ao brief"
                    value={modalReferencia.briefId}
                    onChange={(e) => setModalReferencia((m) => (m ? { ...m, briefId: e.target.value } : m))}
                    inputProps={{ "data-testid": "select-anexar-brief" }}
                  >
                    <option value="">— escolher brief —</option>
                    {briefs.map((b) => (
                      <option key={String(b.id)} value={String(b.id)}>
                        #{String(b.id)} {b.titulo ?? b.nome ?? b.objetivo ?? ""}
                      </option>
                    ))}
                  </Select>
                </FormControl>
                <Button
                  variant="outlined"
                  onClick={() => void anexarReferencia()}
                  disabled={modalReferencia.briefId.trim().length === 0 || modalReferencia.anexando || ocupado !== null}
                  data-testid="botao-anexar-brief"
                  sx={{ minHeight: 40 }}
                >
                  {modalReferencia.anexando ? "Anexando…" : "Anexar referência"}
                </Button>
              </Stack>
              {modalReferencia.contexto.referencia ? (
                <Alert severity="success" data-testid="aviso-anexado" sx={{ mt: 1 }}>
                  {`Referência anexada ao brief em ${String(modalReferencia.contexto.referencia.em)} — o prompt final será injetado na próxima geração deste brief.`}
                </Alert>
              ) : null}
            </Box>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalReferencia(null)} data-testid="botao-fechar-referencia">
            Fechar
          </Button>
        </DialogActions>
      </Dialog>

      {/* Modal: Remixar — prévia da origem + cadeia resultante */}
      <Dialog open={modalRemix !== null} onClose={() => setModalRemix(null)} maxWidth="md" fullWidth>
        <DialogTitle>Remixar asset #{String(modalRemix?.assetId ?? "")}</DialogTitle>
        <DialogContent>
          {modalRemix && (
            <Box>
              <Typography variant="body2" fontWeight={700} sx={{ mb: 0.5 }}>
                Origem (prévia)
              </Typography>
              <Paper variant="outlined" data-testid="previa-remix" sx={{ p: 1, bgcolor: "action.hover" }}>
                <Typography variant="body2" sx={{ wordBreak: "break-all" }}>
                  {modalRemix.origem.url}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {rotuloTipo(modalRemix.origem.tipo)}
                  {modalRemix.origem.tema ? ` · ${modalRemix.origem.tema}` : ""}
                  {modalRemix.origem.assetOrigemId !== null && modalRemix.origem.assetOrigemId !== undefined
                    ? ` · derivado de #${String(modalRemix.origem.assetOrigemId)}`
                    : ""}
                </Typography>
              </Paper>
              <Typography variant="body2" fontWeight={700} sx={{ mt: 1.5, mb: 0.5 }}>
                Cadeia de origem
              </Typography>
              {modalRemix.carregandoCadeia ? (
                <Typography variant="body2" color="text.secondary" data-testid="carregando-cadeia">
                  Resgatando cadeia…
                </Typography>
              ) : (
                <Stack direction="row" spacing={0.5} sx={{ flexWrap: "wrap", gap: 0.5 }} data-testid="cadeia-remix">
                  {(modalRemix.cadeia?.itens ?? []).map((elo) => (
                    <Chip
                      key={String(elo.id)}
                      size="small"
                      variant="outlined"
                      label={`#${String(elo.id)} ${rotuloTipo(elo.tipo)}`}
                      data-testid={`elo-cadeia-${String(elo.id)}`}
                    />
                  ))}
                  <Typography variant="body2" color="text.secondary">
                    →
                  </Typography>
                  <Chip size="small" color="primary" label="novo (remix)" data-testid="elo-novo" />
                  {modalRemix.cadeia?.ciclo ? (
                    <Chip size="small" color="warning" label="cadeia com ciclo" data-testid="alerta-cadeia" />
                  ) : null}
                  {modalRemix.cadeia?.truncada ? (
                    <Chip size="small" color="warning" label={`cadeia truncada (teto ${String(modalRemix.cadeia.teto ?? "?")})`} data-testid="alerta-cadeia" />
                  ) : null}
                </Stack>
              )}
              {modalRemix.erro ? (
                <Alert severity="error" data-testid="erro-remix" sx={{ mt: 1 }}>
                  {modalRemix.erro}
                </Alert>
              ) : null}
              <Divider sx={{ my: 1.5 }} />
              <Stack spacing={1.5}>
                <TextField
                  label="URL do derivado"
                  size="small"
                  fullWidth
                  value={modalRemix.url}
                  onChange={(e) => setModalRemix((m) => (m ? { ...m, url: e.target.value } : m))}
                  slotProps={{ htmlInput: { "data-testid": "input-remix-url" } }}
                />
                <TextField
                  label="Tema"
                  size="small"
                  value={modalRemix.tema}
                  onChange={(e) => setModalRemix((m) => (m ? { ...m, tema: e.target.value } : m))}
                  slotProps={{ htmlInput: { "data-testid": "input-remix-tema" } }}
                />
                <TextField
                  label="Tags"
                  size="small"
                  fullWidth
                  value={modalRemix.tags}
                  onChange={(e) => setModalRemix((m) => (m ? { ...m, tags: e.target.value } : m))}
                  helperText="Separe por vírgula — herdadas da origem se mantidas"
                  slotProps={{ htmlInput: { "data-testid": "input-remix-tags" } }}
                />
                <Stack direction="row" spacing={1.5} sx={{ flexWrap: "wrap", gap: 1 }}>
                  <TextField
                    label="Campanha (id)"
                    size="small"
                    value={modalRemix.campanhaId}
                    onChange={(e) => setModalRemix((m) => (m ? { ...m, campanhaId: e.target.value } : m))}
                    slotProps={{ htmlInput: { "data-testid": "input-remix-campanha" } }}
                  />
                  <TextField
                    label="Peça de origem (id)"
                    size="small"
                    value={modalRemix.pecaOrigemId}
                    onChange={(e) => setModalRemix((m) => (m ? { ...m, pecaOrigemId: e.target.value } : m))}
                    slotProps={{ htmlInput: { "data-testid": "input-remix-peca" } }}
                  />
                </Stack>
              </Stack>
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalRemix(null)} data-testid="botao-cancelar-remix">
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void confirmarRemix()}
            disabled={modalRemix === null || modalRemix.salvando || (modalRemix.url.trim().length === 0)}
            data-testid="botao-confirmar-remix"
          >
            {modalRemix?.salvando ? "Remixando…" : "Remixar"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Modal: Excluir — confirmação; 409 mostra o motivo sem fechar */}
      <Dialog open={modalExcluir !== null} onClose={() => setModalExcluir(null)} maxWidth="xs" fullWidth>
        <DialogTitle>Excluir asset #{String(modalExcluir?.assetId ?? "")}</DialogTitle>
        <DialogContent>
          {modalExcluir && (
            <Box>
              <Typography variant="body2" data-testid="excluir-alvo">
                Remover do acervo: <strong data-testid="excluir-url">{modalExcluir.url}</strong>
              </Typography>
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
                A remoção apaga o registro; o arquivo no storage não é tocado. Assets de peça
                publicada não podem ser excluídos.
              </Typography>
              {modalExcluir.erroBloqueio ? (
                <Alert severity="error" data-testid="bloqueio-exclusao" sx={{ mt: 1.5 }}>
                  {modalExcluir.erroBloqueio}
                </Alert>
              ) : null}
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalExcluir(null)} data-testid="botao-cancelar-excluir">
            Cancelar
          </Button>
          <Button
            color="error"
            variant="contained"
            onClick={() => void confirmarExcluir()}
            disabled={modalExcluir?.confirmando ?? false}
            data-testid="botao-confirmar-excluir"
          >
            {modalExcluir?.confirmando ? "Excluindo…" : "Excluir"}
          </Button>
        </DialogActions>
      </Dialog>

      <Typography variant="caption" color="text.secondary" data-testid="rodape-regras" display="block" sx={{ mt: 2 }}>
        Faceless por regra: o acervo só guarda peças sem rosto/voz do fundador. Reuso é
        referência (não cópia): remix cria asset novo com cadeia rastreável, e exclusão de asset
        publicado é bloqueada na origem.
      </Typography>
    </Box>
  )
}

export default BibliotecaScreen
