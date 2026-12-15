/**
 * ProducaoScreen — kanban `/producao` do Marketing Global (macro #11,
 * subtarefa 3).
 *
 * Colunas = estados do §10 (`STATUS_PECA` de apps/api/src/modules/fluxo/
 * maquina-fluxo.service.ts, espelho do enum de schema.ts): 9 colunas do fluxo
 * principal + raio de exceções (`falho`, `falha_publish`, `cancelado`) no fim.
 *
 * Regras desta tela:
 * - Drag-and-drop HTML5 nativo (MUI + draggable nativo, sem dependência nova).
 *   **Otimista proibido**: o card só move quando o servidor aceita. Ao soltar,
 *   `POST /fluxo/peca/transicao {pecaId, para}` é a única via de mudança de
 *   estado (a máquina §10 vive no back, com audit_log); 409 → snap-back
 *   automático (nunca movemos antes) com o `motivo` retornado visível.
 * - Card FR-03.2: preview (`thumbnailUrl`, placeholder por formato), formato,
 *   agente (do brief pai), modelo (do job), custo (custo_real dos jobs da
 *   peça — mesma regra do back: jobs por brief+rev), tempo
 *   (`duracaoSegundos`, senão elapsed do job em execução), brief pai
 *   (título + chip de status FR-01.4) e `rev`.
 * - Clique no card abre o detalhe (FR-03.3, subtarefa 4): player do
 *   artefato final (`<video>`/`<audio>` por extensão; imagem/thumbnail para
 *   arte/carrossel), downloads (artefinalUrl + thumbnailUrl), prompts por job
 *   (CRUD jobs: prompt/promptFinal/modelo/custo da rev da peça), linhagem de
 *   revisões por briefId/pecaOrigemId (rev antiga nunca sobrescrita),
 *   comentários via CRUD `comentarios_peca` (autor = usuário logado,
 *   criadoEm defaultNow do schema) e as ações da máquina: "Aprovar" →
 *   `POST /fluxo/peca/transicao` (em_revisao→aprovada, auditado) e "Recusar"
 *   → modal com comentário obrigatório → `POST /geracao/revisao` (rev+1 com
 *   instrução injetada — a recusa não é reimplementada aqui) e "Regenerar"
 *   para peça `falho` → modal com comentário **opcional** (vazio = retry sem
 *   alteração) → o mesmo `POST /geracao/revisao`. Peça `gerando`-órfã NÃO
 *   ganha Regenerar: o guard do back (`solicitarNovaRevisao`) bloqueia
 *   `fila|gerando` — o sweeper de locks órfãos primeiro a move para `falho`.
 *   Botões só aparecem quando a aresta vale no espelho client da matriz §10;
 *   o servidor é a barreira dura e revalida tudo.
 * - Dados: listas via CRUD genérico do escopo `marketingglobal` (pecas,
 *   briefs, jobs, agentes_config — leitura liberada; escrita de pecas/jobs é
 *   vetada no back por design). Sem polling: botão "Atualizar" (refresh
 *   manual), único padrão que o projeto exige hoje.
 * - UI: somente `@biblioteca-global/ui` + MUI; nenhum componente paralelo.
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import type { DragEvent as ReactDragEvent, ReactNode } from "react"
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
  Drawer,
  Paper,
  TextField,
  Typography,
} from "@mui/material"
import DragIndicatorRoundedIcon from "@mui/icons-material/DragIndicatorRounded"
import ImageOutlinedIcon from "@mui/icons-material/ImageOutlined"
import PlayArrowOutlinedIcon from "@mui/icons-material/PlayArrowOutlined"
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded"
import ViewCarouselOutlinedIcon from "@mui/icons-material/ViewCarouselOutlined"
import type { CustomScreenComponent } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"
import { useArtefatoBlob } from "./useArtefatoBlob"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-producao"

/** Fallback de prefixo CRUD (o slug real vem da sessão autenticada). */
const SLUG = "marketingglobal"

/** Teto de páginas do CRUD genérico na carga do kanban (pageSize 100). */
const PAGINA_TAM = 100
const PAGINAS_MAX = 10

// ============================================================================
// §10 — estados e rótulos (espelho exato de `pecas.status` do schema.ts)
// ============================================================================

type StatusPeca =
  | "fila"
  | "gerando"
  | "pronta"
  | "em_revisao"
  | "aprovada"
  | "agendada"
  | "publicando"
  | "publicada"
  | "analisando"
  | "falho"
  | "falha_publish"
  | "cancelado"

/** Colunas do fluxo principal, na ordem da máquina §10. */
export const COLUNAS_FLUXO: readonly StatusPeca[] = [
  "fila",
  "gerando",
  "pronta",
  "em_revisao",
  "aprovada",
  "agendada",
  "publicando",
  "publicada",
  "analisando",
]

/** Raio de exceções exibido no fim do board (não faz parte da linha feliz). */
export const COLUNAS_EXCECAO: readonly StatusPeca[] = [
  "falho",
  "falha_publish",
  "cancelado",
]

/**
 * Espelho client da matriz §10 (`TRANSICOES_PECA` de
 * apps/api/src/modules/fluxo/maquina-fluxo.service.ts) — usado APENAS para
 * exibir/ocultar ações; o servidor revalida cada transição (barreira dura).
 * Manter em sincronia com a máquina do back.
 */
export const TRANSICOES_PECA: Readonly<Record<StatusPeca, readonly StatusPeca[]>> = {
  fila: ["gerando", "cancelado"],
  gerando: ["pronta", "falho", "cancelado"],
  pronta: ["em_revisao"],
  em_revisao: ["aprovada", "falho"],
  aprovada: ["agendada"],
  agendada: ["publicando"],
  publicando: ["publicada", "falha_publish"],
  publicada: [],
  analisando: [],
  falho: ["fila", "cancelado"],
  falha_publish: ["publicando", "publicada"],
  cancelado: [],
}

/** Aresta `de → para` existe no espelho client da matriz §10. */
export function transicaoValida(de: StatusPeca, para: StatusPeca): boolean {
  return TRANSICOES_PECA[de].includes(para)
}

const ROTULOS_STATUS: Record<StatusPeca, string> = {
  fila: "Fila",
  gerando: "Gerando",
  pronta: "Pronta",
  em_revisao: "Em revisão",
  aprovada: "Aprovada",
  agendada: "Agendada",
  publicando: "Publicando",
  publicada: "Publicada",
  analisando: "Analisando",
  falho: "Falho",
  falha_publish: "Falha de publicação",
  cancelado: "Cancelado",
}

/** Tom por coluna (borda superior): fase → cor; exceções → vermelho. */
const TONS_STATUS: Record<StatusPeca, string> = {
  fila: "action.disabledBackground",
  gerando: "info.main",
  pronta: "primary.main",
  em_revisao: "warning.main",
  aprovada: "success.main",
  agendada: "info.dark",
  publicando: "secondary.main",
  publicada: "success.dark",
  analisando: "primary.dark",
  falho: "error.main",
  falha_publish: "error.dark",
  cancelado: "text.disabled",
}

// ============================================================================
// Contratos de dados (linhas do CRUD genérico — camelCase do schema.ts)
// ============================================================================

interface PecaRow {
  id: number
  briefId: number
  rev: number
  formato: string
  status: StatusPeca
  thumbnailUrl: string | null
  artefinalUrl: string | null
  duracaoSegundos: number | null
  /** Linhagem de revisões: versão anterior da mesma peça (nunca sobrescrita). */
  pecaOrigemId?: number | null
}

/** Linha de `comentarios_peca` (criadoEm vem do defaultNow do schema). */
interface ComentarioRow {
  id: number
  pecaId: number
  autor: string
  texto: string
  criadoEm: string | null
}

interface BriefRow {
  id: number
  titulo: string
  /** FR-01.4: rascunho | aprovado_geracao | em_producao | concluido | cancelado */
  status: string | null
  agenteId: number | null
}

interface JobRow {
  id: number
  briefId: number | null
  tipo: string | null
  modelo: string | null
  rev: number | null
  status: string | null
  custoEstimadoCentavos: number | null
  custoRealCentavos: number | null
  duracaoSegundos: number | null
  inicio: string | null
  fim?: string | null
  provider?: string | null
  prompt?: string | null
  promptFinal?: string | null
}

interface AgenteRow {
  id: number
  nome: string
}

/** Resposta de `GET /geracao/status?briefId=` (StatusConsolidado do back). */
interface StatusConsolidado {
  brief: { id: number; titulo: string; status: string | null } | null
  pecas: Array<{ id: number; rev: number; status: string }>
  jobs: Array<{
    id: number
    tipo: string | null
    status: string
    rev: number | null
    custoRealCentavos: number | null
  }>
  custo: { estimadoCentavos: number; realCentavos: number; acumuladoCentavos: number }
}

interface Paginacao<T> {
  items?: T[]
  total?: number
}

/** Resposta de `POST /fluxo/peca/transicao` (ResultadoTransicaoPeca). */
interface ResultadoTransicao {
  pecaId: number
  de: string
  para: string
  rev: number
  status: string
  custoAcumuladoCentavos: number
}

/** Resposta de `POST /geracao/revisao` (ResultadoSolicitacaoGeracao). */
interface ResultadoRevisao {
  pecaId: number
  rev: number
  jobIds: number[]
  custoEstimadoCentavos: number
}

const ROTULOS_FORMATO: Record<string, string> = {
  arte: "Arte",
  video_30s: "Vídeo 30s",
  video_60s: "Vídeo 60s",
  short: "Short",
  carrossel: "Carrossel",
}

const ROTULOS_STATUS_BRIEF: Record<string, string> = {
  rascunho: "Rascunho",
  aprovado_geracao: "Aprovado (geração)",
  em_producao: "Em produção",
  concluido: "Concluído",
  cancelado: "Cancelado",
}

const CORES_STATUS_BRIEF: Record<string, "default" | "info" | "primary" | "success" | "warning"> = {
  rascunho: "default",
  aprovado_geracao: "info",
  em_producao: "warning",
  concluido: "success",
  cancelado: "default",
}

// ============================================================================
// Helpers puros de exibição
// ============================================================================

const FORMATO_MOEDA = new Intl.NumberFormat("pt-BR", {
  style: "currency",
  currency: "BRL",
})

/** Centavos → "R$ X,XX"; `null` quando nada registrado (honesto: não inventa). */
function moedaBRL(centavos: number | null | undefined): string | null {
  if (typeof centavos !== "number" || !Number.isFinite(centavos)) return null
  return FORMATO_MOEDA.format(centavos / 100)
}

/** Segundos → "m:ss" (peças de 30/60s e shorts cabem aqui). */
function tempoRelogio(segundos: number): string {
  const s = Math.max(0, Math.round(segundos))
  const m = Math.floor(s / 60)
  return `${String(m)}:${String(s % 60).padStart(2, "0")}`
}

/** Tempo do card: duração da peça → soma dos jobs → elapsed do job gerando. */
function tempoDoCard(peca: PecaRow, jobs: JobRow[], agora: number): string {
  if (typeof peca.duracaoSegundos === "number" && peca.duracaoSegundos > 0) {
    return tempoRelogio(peca.duracaoSegundos)
  }
  const soma = jobs.reduce(
    (acc, j) => acc + (typeof j.duracaoSegundos === "number" ? j.duracaoSegundos : 0),
    0,
  )
  if (soma > 0) return tempoRelogio(soma)
  const emExecucao = jobs.find((j) => j.status === "gerando" && j.inicio)
  if (emExecucao?.inicio) {
    const inicioMs = Date.parse(emExecucao.inicio)
    if (Number.isFinite(inicioMs) && inicioMs <= agora) {
      const min = Math.max(0, Math.floor((agora - inicioMs) / 60_000))
      return min < 1 ? "<1min" : `há ${String(min)}min`
    }
  }
  return "—"
}

/** Custo real da peça: SUM dos `custoRealCentavos` dos jobs da peça. */
function custoRealDaPeca(jobs: JobRow[]): number | null {
  let total = 0
  let visto = false
  for (const j of jobs) {
    if (typeof j.custoRealCentavos === "number") {
      total += j.custoRealCentavos
      visto = true
    }
  }
  return visto ? total : null
}

/** Mensagem legível de erro vinda do ApiError do back (details.motivo tem prioridade). */
function textoDoErro(erro: unknown): string {
  if (erro && typeof erro === "object") {
    const bruto = erro as { message?: unknown; details?: unknown }
    const d = bruto.details
    if (d && typeof d === "object") {
      const motivo = (d as { motivo?: unknown }).motivo
      if (typeof motivo === "string" && motivo.trim().length > 0) return motivo.trim()
    }
    if (typeof bruto.message === "string" && bruto.message.trim().length > 0) {
      return bruto.message.trim()
    }
  }
  return "Erro inesperado ao falar com a API."
}

function ehStatusPeca(valor: string): valor is StatusPeca {
  return (
    (COLUNAS_FLUXO as readonly string[]).includes(valor) ||
    (COLUNAS_EXCECAO as readonly string[]).includes(valor)
  )
}

// ============================================================================
// Helpers do detalhe (FR-03.3)
// ============================================================================

/**
 * Classe do artefato final para o player: extensão da URL manda (vídeo/áudio
 * via `<video>`/`<audio>`); arte/carrossel caem na trilha de imagem
 * (thumbnail/arte estática).
 */
export function classeDoArtefato(
  url: string | null | undefined,
  formato: string,
): "video" | "audio" | "imagem" {
  const ext =
    (url ?? "").split("?")[0]?.split("#")[0]?.split(".").pop()?.toLowerCase() ?? ""
  if (["mp4", "webm", "mov", "m4v", "mkv", "ogv"].includes(ext)) return "video"
  if (["mp3", "wav", "ogg", "oga", "m4a", "aac", "flac"].includes(ext)) return "audio"
  if (formato === "arte" || formato === "carrossel") return "imagem"
  // Formato de vídeo sem extensão reconhecível: melhor tentar <video> do
  // que exibir nada (degrada para a thumbnail via `poster`).
  return url ? "video" : "imagem"
}

/** Data/hora da revisão: último timestamp conhecido dos jobs daquela rev. */
export function dataDaRevisao(jobs: JobRow[]): string | null {
  let melhor: number | null = null
  for (const job of jobs) {
    for (const cru of [job.fim, job.inicio]) {
      if (typeof cru !== "string" || cru.length === 0) continue
      const ms = Date.parse(cru)
      if (Number.isFinite(ms) && (melhor == null || ms > melhor)) melhor = ms
    }
  }
  return melhor == null ? null : new Date(melhor).toLocaleString("pt-BR")
}

/** Timestamp persistido (`criadoEm` do defaultNow) em pt-BR legível. */
function formatarCriadoEm(valor: string | null): string {
  if (typeof valor !== "string" || valor.length === 0) return "—"
  const ms = Date.parse(valor)
  if (!Number.isFinite(ms)) return valor
  return new Date(ms).toLocaleString("pt-BR")
}

/**
 * Ator do comentário — mesmo padrão textual do back (`atorDaSessao` em
 * fluxo/geracao): nome → username → email → id. O servidor grava o autor da
 * sessão; a UI rotula e envia em conformidade.
 */
function autorDaSessao(usuario: unknown): string {
  if (usuario && typeof usuario === "object") {
    const u = usuario as {
      id?: number | string
      nome?: unknown
      username?: unknown
      email?: unknown
    }
    const nome = typeof u.nome === "string" ? u.nome.trim() : ""
    const username = typeof u.username === "string" ? u.username.trim() : ""
    const email = typeof u.email === "string" ? u.email.trim() : ""
    const ator = nome || username || email
    if (ator) return ator
    if (u.id != null) return `usuario:${String(u.id)}`
  }
  return "usuário"
}

// ============================================================================
// CARD FR-03.2
// ============================================================================

interface CardProps {
  peca: PecaRow
  brief: BriefRow | undefined
  nomeAgente: string | null
  resumo: { modelo: string | null; custoCentavos: number | null; tempo: string }
  ocupado: boolean
  onArrastarInicio: (peca: PecaRow, evento: ReactDragEvent<HTMLDivElement>) => void
  onArrastarFim: () => void
  onAbrirDetalhe: (peca: PecaRow) => void
}

function PecaCard({
  peca,
  brief,
  nomeAgente,
  resumo,
  ocupado,
  onArrastarInicio,
  onArrastarFim,
  onAbrirDetalhe,
}: CardProps) {
  const rotuloFormato = ROTULOS_FORMATO[peca.formato] ?? peca.formato
  const statusBrief = brief?.status ?? null
  return (
    <Paper
      data-testid={`peca-card-${String(peca.id)}`}
      elevation={0}
      draggable
      onDragStart={(evento) => onArrastarInicio(peca, evento)}
      onDragEnd={onArrastarFim}
      onClick={() => onAbrirDetalhe(peca)}
      sx={{
        p: 1,
        mb: 1,
        cursor: "grab",
        borderRadius: 1.5,
        border: "1px solid",
        borderColor: "divider",
        borderTop: "3px solid",
        borderTopColor: TONS_STATUS[peca.status] ?? "divider",
        opacity: ocupado ? 0.55 : 1,
        transition: "box-shadow .15s ease",
        "&:hover": { boxShadow: 2 },
        minWidth: 0,
      }}
    >
      {/* Preview (thumbnailUrl; placeholder por formato quando não há arte) */}
      <Box
        sx={{
          height: 84,
          borderRadius: 1,
          overflow: "hidden",
          bgcolor: "action.hover",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "text.secondary",
          mb: 0.75,
        }}
      >
        {peca.thumbnailUrl ? (
          <Box
            component="img"
            src={peca.thumbnailUrl}
            alt={`Preview da peça ${String(peca.id)}`}
            loading="lazy"
            sx={{ width: "100%", height: "100%", objectFit: "cover" }}
          />
        ) : peca.formato === "carrossel" ? (
          <ViewCarouselOutlinedIcon fontSize="small" data-testid={`card-placeholder-${String(peca.id)}`} />
        ) : peca.formato === "arte" ? (
          <ImageOutlinedIcon fontSize="small" data-testid={`card-placeholder-${String(peca.id)}`} />
        ) : (
          <PlayArrowOutlinedIcon fontSize="small" data-testid={`card-placeholder-${String(peca.id)}`} />
        )}
      </Box>

      {/* Formato + rev + manípulo de arraste */}
      <Box sx={{ display: "flex", alignItems: "center", gap: 0.5, mb: 0.5 }}>
        <Chip size="small" label={rotuloFormato} sx={{ height: 20, fontSize: 11 }} />
        <Chip
          size="small"
          variant="outlined"
          label={`rev ${String(peca.rev)}`}
          data-testid={`card-rev-${String(peca.id)}`}
          sx={{ height: 20, fontSize: 11, fontFamily: "monospace" }}
        />
        <Box sx={{ flex: 1 }} />
        <DragIndicatorRoundedIcon
          fontSize="small"
          sx={{ color: "text.disabled", width: 16, height: 16 }}
        />
      </Box>

      {/* Brief pai (título + chip de status FR-01.4) */}
      <Box sx={{ display: "flex", alignItems: "center", gap: 0.5, mb: 0.75, minWidth: 0 }}>
        <Typography
          variant="caption"
          data-testid={`card-brief-${String(peca.id)}`}
          sx={{ fontWeight: 600, lineHeight: 1.3, minWidth: 0, flex: "0 1 auto" }}
        >
          {brief?.titulo ?? `Brief #${String(peca.briefId)}`}
        </Typography>
        <Chip
          size="small"
          data-testid={`card-brief-status-${String(peca.id)}`}
          label={statusBrief ? (ROTULOS_STATUS_BRIEF[statusBrief] ?? statusBrief) : "sem status"}
          color={statusBrief ? (CORES_STATUS_BRIEF[statusBrief] ?? "default") : "default"}
          variant={statusBrief ? "filled" : "outlined"}
          sx={{ height: 18, fontSize: 10 }}
        />
      </Box>

      {/* Agente / Modelo / Custo / Tempo */}
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: 0.25,
        }}
      >
        <CampoCard rotulo="Agente" valor={nomeAgente ?? "—"} testid={`card-agente-${String(peca.id)}`} />
        <CampoCard rotulo="Modelo" valor={resumo.modelo ?? "—"} testid={`card-modelo-${String(peca.id)}`} />
        <CampoCard
          rotulo="Custo"
          valor={moedaBRL(resumo.custoCentavos) ?? "—"}
          testid={`card-custo-${String(peca.id)}`}
        />
        <CampoCard rotulo="Tempo" valor={resumo.tempo} testid={`card-tempo-${String(peca.id)}`} />
      </Box>
    </Paper>
  )
}

function CampoCard({ rotulo, valor, testid }: { rotulo: string; valor: string; testid: string }) {
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography variant="caption" sx={{ display: "block", color: "text.secondary", fontSize: 10 }}>
        {rotulo}
      </Typography>
      <Typography
        variant="caption"
        data-testid={testid}
        noWrap
        sx={{ display: "block", fontWeight: 600, fontSize: 11.5 }}
        title={valor}
      >
        {valor}
      </Typography>
    </Box>
  )
}

// ============================================================================
// TELA
// ============================================================================

const ProducaoScreen: CustomScreenComponent = function ProducaoScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`

  const [pecas, setPecas] = useState<PecaRow[]>([])
  const [briefs, setBriefs] = useState<Record<number, BriefRow>>({})
  const [jobs, setJobs] = useState<JobRow[]>([])
  const [agentes, setAgentes] = useState<Record<number, string>>({})
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)

  const [recusa, setRecusa] = useState<{
    pecaId: number
    para: StatusPeca
    motivo: string
  } | null>(null)
  const [transicionandoId, setTransicionandoId] = useState<number | null>(null)
  const [arrastando, setArrastando] = useState<{ id: number; de: StatusPeca } | null>(null)

  const [detalheId, setDetalheId] = useState<number | null>(null)
  const [detalheConsolidado, setDetalheConsolidado] = useState<StatusConsolidado | null>(null)
  const [detalheCarregando, setDetalheCarregando] = useState(false)
  // FR-03.3: comentários, formulário de recusa e erros de ação do detalhe.
  const [detalheComentarios, setDetalheComentarios] = useState<ComentarioRow[]>([])
  const [detalheComentariosCarregando, setDetalheComentariosCarregando] = useState(false)
  const [novoComentario, setNovoComentario] = useState("")
  const [enviandoComentario, setEnviandoComentario] = useState(false)
  const [erroDetalhe, setErroDetalhe] = useState<string | null>(null)
  const [recusaModal, setRecusaModal] = useState<{ pecaId: number; texto: string } | null>(null)
  const [enviandoRecusa, setEnviandoRecusa] = useState(false)
  // Regenerar (peça `falho`): mesmo endpoint da recusa, comentário OPCIONAL.
  const [regenerarModal, setRegenerarModal] = useState<{ pecaId: number; texto: string } | null>(
    null,
  )
  const [enviandoRegenerar, setEnviandoRegenerar] = useState(false)

  // ---- Carga (CRUD genérico, leitura liberada do escopo) -------------------

  const listar = useCallback(
    async <T,>(recurso: string): Promise<T[]> => {
      if (!bundle) return []
      const acumulo: T[] = []
      for (let pagina = 1; pagina <= PAGINAS_MAX; pagina++) {
        const resposta = await bundle.http.request<Paginacao<T>>(
          "GET",
          `${prefixo}/${recurso}`,
          { query: { page: pagina, pageSize: PAGINA_TAM }, auth: "access" },
        )
        const lote = resposta?.items ?? []
        acumulo.push(...lote)
        const total = typeof resposta?.total === "number" ? resposta.total : acumulo.length
        if (lote.length === 0 || acumulo.length >= total) break
      }
      return acumulo
    },
    [bundle, prefixo],
  )

  const carregar = useCallback(async () => {
    if (!bundle) {
      setCarregando(false)
      setErroCarga("Sessão indisponível — faça login para ver o kanban.")
      return
    }
    setCarregando(true)
    setErroCarga(null)
    try {
      const [listaPecas, listaBriefs, listaJobs, listaAgentes] = await Promise.all([
        listar<PecaRow>("pecas"),
        listar<BriefRow>("briefs"),
        listar<JobRow>("jobs"),
        listar<AgenteRow>("agentes_config"),
      ])
      setPecas(listaPecas.filter((p) => ehStatusPeca(String(p.status))))
      setBriefs(Object.fromEntries(listaBriefs.map((b) => [Number(b.id), b])))
      setJobs(listaJobs)
      setAgentes(Object.fromEntries(listaAgentes.map((a) => [Number(a.id), a.nome])))
    } catch (erro) {
      setErroCarga(textoDoErro(erro))
    } finally {
      setCarregando(false)
    }
  }, [bundle, listar])

  useEffect(() => {
    void carregar()
  }, [carregar])

  // ---- Derivações (jobs por brief+rev — mesma regra de custo do back) ------

  const jobsPorChave = useMemo(() => {
    const mapa = new Map<string, JobRow[]>()
    for (const job of jobs) {
      if (job.briefId == null) continue
      const chave = `${String(job.briefId)}:${String(job.rev ?? "?")}`
      const lista = mapa.get(chave) ?? []
      lista.push(job)
      mapa.set(chave, lista)
    }
    return mapa
  }, [jobs])

  const resumoDaPeca = useCallback(
    (peca: PecaRow) => {
      const doJob = jobsPorChave.get(`${String(peca.briefId)}:${String(peca.rev)}`) ?? []
      const comModelo = doJob.filter((j) => typeof j.modelo === "string" && j.modelo.length > 0)
      return {
        modelo: comModelo.length > 0 ? (comModelo[comModelo.length - 1]?.modelo ?? null) : null,
        custoCentavos: custoRealDaPeca(doJob),
        tempo: tempoDoCard(peca, doJob, Date.now()),
      }
    },
    [jobsPorChave],
  )

  // ---- Drag & drop → transição server-side (fonte de verdade) --------------

  const aoInicioArraste = useCallback((peca: PecaRow, evento: ReactDragEvent<HTMLDivElement>) => {
    setRecusa(null)
    setArrastando({ id: peca.id, de: peca.status })
    try {
      evento.dataTransfer?.setData("text/plain", String(peca.id))
      if (evento.dataTransfer) evento.dataTransfer.effectAllowed = "move"
    } catch {
      /* jsdom: dataTransfer pode ser nulo — o estado `arrastando` cobre */
    }
  }, [])

  const aoFimArraste = useCallback(() => setArrastando(null), [])

  /** FR-01.4: status do brief pai relido do servidor após transição/ação. */
  const relerBrief = useCallback(
    async (briefId: number) => {
      if (!bundle) return
      try {
        const briefAtualizado = await bundle.http.request<BriefRow>(
          "GET",
          `${prefixo}/briefs/${String(briefId)}`,
          { auth: "access" },
        )
        if (briefAtualizado?.id != null) {
          setBriefs((atual) => ({ ...atual, [Number(briefAtualizado.id)]: briefAtualizado }))
        }
      } catch {
        /* chip defasado é cosmético; a próxima carga conserta */
      }
    },
    [bundle, prefixo],
  )

  /**
   * Ao soltar: NUNCA move antes. Chama o back; sucesso → o card vai para o
   * estado que o servidor confirmou; 409 → o card fica onde está (snap-back
   * é a consequência natural de não termos movido) e o motivo aparece.
   */
  const aoSoltar = useCallback(
    async (destino: StatusPeca) => {
      if (!bundle || !arrastando || transicionandoId != null) return
      const origem = arrastando
      setArrastando(null)
      if (origem.de === destino) return
      const peca = pecas.find((p) => p.id === origem.id)
      if (!peca) return

      setRecusa(null)
      setTransicionandoId(peca.id)
      try {
        const resultado = await bundle.http.request<ResultadoTransicao>(
          "POST",
          "/fluxo/peca/transicao",
          { body: { pecaId: peca.id, para: destino }, auth: "access" },
        )
        // Servidor aceitou: move com o estado confirmado por ele.
        setPecas((atual) =>
          atual.map((p) =>
            p.id === peca.id
              ? {
                  ...p,
                  status: (resultado?.status ?? destino) as StatusPeca,
                  rev: typeof resultado?.rev === "number" ? resultado.rev : p.rev,
                }
              : p,
          ),
        )
        // FR-01.4: o chip do brief pai é relido do servidor após transição.
        void relerBrief(peca.briefId)
      } catch (erro) {
        const status = (erro as { status?: number })?.status
        if (status === 409 || status === 404) {
          setRecusa({ pecaId: peca.id, para: destino, motivo: textoDoErro(erro) })
        } else {
          setErroCarga(textoDoErro(erro))
        }
        // Sem mudança local em caso de recusa → snap-back garantido.
      } finally {
        setTransicionandoId(null)
      }
    },
    [bundle, arrastando, transicionandoId, pecas, relerBrief],
  )

  const aoPassarSobre = useCallback(
    (evento: ReactDragEvent<HTMLDivElement>, destino: StatusPeca) => {
      if (!arrastando || arrastando.de === destino) return
      evento.preventDefault()
      if (evento.dataTransfer) evento.dataTransfer.dropEffect = "move"
    },
    [arrastando],
  )

  // ---- Detalhe (FR-03.3): consolidado + comentários da peça ----------------

  /** GET do CRUD `comentarios_peca` filtrado por pecaId (mais novos primeiro). */
  const carregarComentarios = useCallback(
    async (pecaId: number) => {
      if (!bundle) return
      setDetalheComentariosCarregando(true)
      try {
        const resposta = await bundle.http.request<Paginacao<ComentarioRow>>(
          "GET",
          `${prefixo}/comentarios_peca`,
          {
            query: { pecaId, orderBy: "criadoEm:desc", pageSize: PAGINA_TAM },
            auth: "access",
          },
        )
        setDetalheComentarios(resposta?.items ?? [])
      } catch {
        // Lista vazia é preferível a travar o restante do detalhe.
        setDetalheComentarios([])
      } finally {
        setDetalheComentariosCarregando(false)
      }
    },
    [bundle, prefixo],
  )

  const aoAbrirDetalhe = useCallback(
    async (peca: PecaRow) => {
      if (!bundle) return
      setDetalheId(peca.id)
      setDetalheCarregando(true)
      setDetalheConsolidado(null)
      setDetalheComentarios([])
      setNovoComentario("")
      setRecusaModal(null)
      setRegenerarModal(null)
      setErroDetalhe(null)
      try {
        const consolidado = await bundle.http.request<StatusConsolidado>(
          "GET",
          "/geracao/status",
          { query: { briefId: peca.briefId }, auth: "access" },
        )
        setDetalheConsolidado(consolidado)
      } catch {
        // Detalhe degradado: mostra o que o card já tem.
        setDetalheConsolidado(null)
      } finally {
        setDetalheCarregando(false)
      }
      void carregarComentarios(peca.id)
    },
    [bundle, carregarComentarios],
  )

  /**
   * Comentário → CRUD `comentarios_peca` no escopo do projeto: pecaId, autor
   * = usuário logado, texto obrigatório; `criadoEm` é persistido pelo
   * defaultNow do schema (nunca pelo body). Após criar, a lista é relida do
   * banco — o item aparece com o timestamp que o servidor gravou.
   */
  const enviarComentario = useCallback(async () => {
    if (!bundle || detalheId == null || enviandoComentario) return
    const texto = novoComentario.trim()
    if (texto.length === 0) {
      setErroDetalhe("O comentário é obrigatório.")
      return
    }
    setErroDetalhe(null)
    setEnviandoComentario(true)
    try {
      await bundle.http.request(
        "POST",
        `${prefixo}/comentarios_peca`,
        {
          body: { pecaId: detalheId, autor: autorDaSessao(auth?.usuario), texto },
          auth: "access",
        },
      )
      setNovoComentario("")
      await carregarComentarios(detalheId)
    } catch (erro) {
      setErroDetalhe(textoDoErro(erro))
    } finally {
      setEnviandoComentario(false)
    }
  }, [bundle, detalheId, enviandoComentario, novoComentario, prefixo, auth, carregarComentarios])

  /** Aprovação simples: única aresta em_revisao→aprovada, auditada no back. */
  const aprovarPeca = useCallback(
    async (peca: PecaRow) => {
      if (!bundle || transicionandoId != null) return
      if (!transicaoValida(peca.status, "aprovada")) return // espelho; back revalida
      setErroDetalhe(null)
      setTransicionandoId(peca.id)
      try {
        const resultado = await bundle.http.request<ResultadoTransicao>(
          "POST",
          "/fluxo/peca/transicao",
          { body: { pecaId: peca.id, para: "aprovada" }, auth: "access" },
        )
        setPecas((atual) =>
          atual.map((p) =>
            p.id === peca.id
              ? {
                  ...p,
                  status: (resultado?.status ?? "aprovada") as StatusPeca,
                  rev: typeof resultado?.rev === "number" ? resultado.rev : p.rev,
                }
              : p,
          ),
        )
        void relerBrief(peca.briefId)
      } catch (erro) {
        setErroDetalhe(textoDoErro(erro))
      } finally {
        setTransicionandoId(null)
      }
    },
    [bundle, transicionandoId, relerBrief],
  )

  /**
   * Recusa NÃO reimplementada: modal com comentário obrigatório →
   * `POST /geracao/revisao` (rev+1 com instrução injetada, peça original
   * intacta). Sucesso → recarrega o board (nova rev na linhagem).
   */
  const enviarRecusa = useCallback(async () => {
    if (!bundle || recusaModal == null || enviandoRecusa) return
    const peca = pecas.find((p) => p.id === recusaModal.pecaId)
    if (!peca) return
    const comentario = recusaModal.texto.trim()
    if (comentario.length === 0) {
      setErroDetalhe("A recusa exige comentário — é a instrução da correção.")
      return
    }
    setErroDetalhe(null)
    setEnviandoRecusa(true)
    try {
      const resultado = await bundle.http.request<ResultadoRevisao>(
        "POST",
        "/geracao/revisao",
        { body: { briefId: peca.briefId, pecaOrigemId: peca.id, comentario }, auth: "access" },
      )
      setRecusaModal(null)
      void carregar()
      if (resultado?.pecaId != null && resultado.pecaId !== peca.id) {
        setDetalheId(resultado.pecaId)
        setDetalheCarregando(true)
        setDetalheConsolidado(null)
        setDetalheComentarios([])
        try {
          const consolidado = await bundle.http.request<StatusConsolidado>(
            "GET",
            "/geracao/status",
            { query: { briefId: peca.briefId }, auth: "access" },
          )
          setDetalheConsolidado(consolidado)
        } catch {
          setDetalheConsolidado(null)
        } finally {
          setDetalheCarregando(false)
        }
        void carregarComentarios(resultado.pecaId)
      }
    } catch (erro) {
      setErroDetalhe(textoDoErro(erro))
    } finally {
      setEnviandoRecusa(false)
    }
  }, [bundle, recusaModal, enviandoRecusa, pecas, carregar, carregarComentarios])

  /**
   * Regenerar (UC-01, alternativa de falha): peça `falho` → rev+1 via o mesmo
   * `POST /geracao/revisao` da recusa, com comentário **opcional** — vazio é
   * "retry sem alteração" (o back trata comentario ausente como null e não
   * injeta instrução). NÃO reusa a validação obrigatória de `enviarRecusa`:
   * recusa é decisão editorial, regenerar é retomada de esteira. Sucesso →
   * recarrega o board (rev+1 entra na linhagem; a origem `falho` permanece
   * intacta — nunca sobrescrita) e abre o detalhe da nova rev (mesmo padrão
   * de `enviarRecusa:944`). Peça `gerando`-órfã não passa por aqui: o guard
   * do back bloqueia `fila|gerando`; o sweeper a move para `falho` antes.
   */
  const enviarRegenerar = useCallback(async () => {
    if (!bundle || regenerarModal == null || enviandoRegenerar) return
    const peca = pecas.find((p) => p.id === regenerarModal.pecaId)
    if (!peca) return
    const comentario = regenerarModal.texto.trim()
    setErroDetalhe(null)
    setEnviandoRegenerar(true)
    try {
      const body: { briefId: number; pecaOrigemId: number; comentario?: string } = {
        briefId: peca.briefId,
        pecaOrigemId: peca.id,
      }
      if (comentario.length > 0) body.comentario = comentario
      const resultado = await bundle.http.request<ResultadoRevisao>(
        "POST",
        "/geracao/revisao",
        { body, auth: "access" },
      )
      setRegenerarModal(null)
      void carregar()
      if (resultado?.pecaId != null && resultado.pecaId !== peca.id) {
        setDetalheId(resultado.pecaId)
        setDetalheCarregando(true)
        setDetalheConsolidado(null)
        setDetalheComentarios([])
        try {
          const consolidado = await bundle.http.request<StatusConsolidado>(
            "GET",
            "/geracao/status",
            { query: { briefId: peca.briefId }, auth: "access" },
          )
          setDetalheConsolidado(consolidado)
        } catch {
          setDetalheConsolidado(null)
        } finally {
          setDetalheCarregando(false)
        }
        void carregarComentarios(resultado.pecaId)
      }
    } catch (erro) {
      setErroDetalhe(textoDoErro(erro))
    } finally {
      setEnviandoRegenerar(false)
    }
  }, [bundle, regenerarModal, enviandoRegenerar, pecas, carregar, carregarComentarios])

  // ---- Render --------------------------------------------------------------

  const colunasPrincipais = (
    <Box
      sx={{
        display: "flex",
        gap: 1.25,
        overflowX: "auto",
        pb: 1,
        alignItems: "flex-start",
      }}
    >
      {COLUNAS_FLUXO.map((status) => (
        <Coluna
          key={status}
          status={status}
          pecas={pecas.filter((p) => p.status === status)}
          arrastandoDe={arrastando?.de ?? null}
          ocupado={transicionandoId != null}
          briefs={briefs}
          nomesAgente={agentes}
          resumoDaPeca={resumoDaPeca}
          onInicioArraste={aoInicioArraste}
          onFimArraste={aoFimArraste}
          onPassarSobre={aoPassarSobre}
          onSoltar={(destino) => void aoSoltar(destino)}
          onAbrirDetalhe={(peca) => void aoAbrirDetalhe(peca)}
        />
      ))}
    </Box>
  )

  const detalhePeca = detalheId == null ? null : (pecas.find((p) => p.id === detalheId) ?? null)

  // Derivações do detalhe (FR-03.3) — jobs da rev, linhagem e ações válidas.
  const detalheArteUrl = detalhePeca?.artefinalUrl ?? null
  const detalheClasse = detalhePeca
    ? classeDoArtefato(detalheArteUrl, detalhePeca.formato)
    : ("imagem" as const)

  // F-UI-2: as colunas guardam a CHAVE do bucket — nunca é URL http. O player
  // e os downloads consomem os bytes pela rota autenticada
  // GET /geracao/pecas/:id/artefato (?tipo=thumbnail para a thumb); o hook
  // revoga o object URL ao trocar/fechar o drawer (sem leak). Enquanto os
  // bytes não chegam, a trilha de vídeo/áudio espera (blob ainda não existe).
  const artefatoBlob = useArtefatoBlob(bundle, detalheId, detalheArteUrl)
  const thumbnailBlob = useArtefatoBlob(
    bundle,
    detalheId,
    detalhePeca?.thumbnailUrl ?? null,
    "thumbnail",
  )
  const arteBlobUrl = artefatoBlob.url
  const thumbnailUrl = thumbnailBlob.url
  const detalheSemArte = detalhePeca != null && !detalheArteUrl && !detalhePeca.thumbnailUrl
  const detalheJobs = detalhePeca
    ? (jobsPorChave.get(`${String(detalhePeca.briefId)}:${String(detalhePeca.rev)}`) ?? [])
    : []
  // Linhagem de revisões: toda rev do mesmo brief é a mesma linha de peças
  // (cada rev_N é uma linha nova; `pecaOrigemId` aponta a anterior — a
  // anterior nunca é sobrescrita).
  const detalheLinhagem = detalhePeca
    ? pecas
        .filter((p) => p.briefId === detalhePeca.briefId)
        .slice()
        .sort((a, b) => a.rev - b.rev)
    : []
  const podeAprovar = detalhePeca ? transicaoValida(detalhePeca.status, "aprovada") : false
  // Espelho do guard do back (`solicitarNovaRevisao`): recusar só após a
  // peça existir como produto — pronta | em_revisao | aprovada.
  const podeRecusar =
    detalhePeca != null &&
    (detalhePeca.status === "pronta" ||
      detalhePeca.status === "em_revisao" ||
      detalhePeca.status === "aprovada")
  // Espelho do guard do back (`solicitarNovaRevisao`): só `falho` regenera —
  // a máquina §10 permite falho→fila (TRANSICOES_PECA:129). `gerando`-órfã
  // NÃO ganha Regenerar direto: o back bloqueia `fila|gerando` e o sweeper de
  // locks órfãos primeiro a converte em `falho`.
  const podeRegenerar = detalhePeca != null && detalhePeca.status === "falho"

  return (
    <Box data-testid="producao-screen" sx={{ width: "100%", minWidth: 0 }}>
      {/* Cabeçalho */}
      <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 1.5, flexWrap: "wrap" }}>
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="h5" component="h1" sx={{ fontWeight: 800 }}>
            Produção
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Kanban da máquina de estados (§10) — o servidor valida cada transição e audita em
            audit_log; o card só muda de coluna quando o back aceita.
          </Typography>
        </Box>
        <Box sx={{ flex: 1 }} />
        <Button
          size="small"
          startIcon={<RefreshRoundedIcon />}
          onClick={() => void carregar()}
          disabled={carregando || transicionandoId != null}
          data-testid="botao-atualizar"
        >
          Atualizar
        </Button>
      </Box>

      {/* Motivo de recusa (409) — visível, com o card permanecendo na origem */}
      {recusa && (
        <Alert
          severity="warning"
          data-testid="recusa-alert"
          onClose={() => setRecusa(null)}
          sx={{ mb: 1.5 }}
        >
          Transição «{ROTULOS_STATUS[recusa.para]}» recusada para a peça{" "}
          {String(recusa.pecaId)}: {recusa.motivo}
        </Alert>
      )}

      {erroCarga && (
        <Alert severity="error" data-testid="erro-alert" onClose={() => setErroCarga(null)} sx={{ mb: 1.5 }}>
          {erroCarga}
        </Alert>
      )}

      {carregando ? (
        <Box sx={{ display: "flex", alignItems: "center", gap: 1, py: 4 }}>
          <CircularProgress size={20} data-testid="loading-spinner" />
          <Typography variant="body2" color="text.secondary">
            Carregando peças…
          </Typography>
        </Box>
      ) : (
        <>
          {colunasPrincipais}

          {/* Raio de exceções do §10, separado do fluxo principal */}
          <Divider sx={{ my: 1.5 }}>
            <Chip size="small" label="Exceções" sx={{ fontSize: 11 }} />
          </Divider>
          <Box
            sx={{
              display: "flex",
              gap: 1.25,
              overflowX: "auto",
              alignItems: "flex-start",
            }}
          >
            {COLUNAS_EXCECAO.map((status) => (
              <Coluna
                key={status}
                status={status}
                pecas={pecas.filter((p) => p.status === status)}
                arrastandoDe={arrastando?.de ?? null}
                ocupado={transicionandoId != null}
                briefs={briefs}
                nomesAgente={agentes}
                resumoDaPeca={resumoDaPeca}
                onInicioArraste={aoInicioArraste}
                onFimArraste={aoFimArraste}
                onPassarSobre={aoPassarSobre}
                onSoltar={(destino) => void aoSoltar(destino)}
                onAbrirDetalhe={(peca) => void aoAbrirDetalhe(peca)}
                excecao
              />
            ))}
          </Box>
        </>
      )}

      {/* Detalhe da peça (FR-03.3): player, downloads, prompts por job,
          linhagem de revisões, comentários persistidos e ações da máquina. */}
      <Drawer
        anchor="right"
        open={detalheId != null}
        onClose={() => setDetalheId(null)}
        data-testid="detalhe-drawer"
      >
        <Box sx={{ width: { xs: "100%", sm: 460 }, p: 2, minWidth: 280 }}>
          {detalhePeca ? (
            <>
              <Typography variant="h6" sx={{ fontWeight: 700 }}>
                Peça {String(detalhePeca.id)} · rev {String(detalhePeca.rev)}
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                {ROTULOS_FORMATO[detalhePeca.formato] ?? detalhePeca.formato} ·{" "}
                {ROTULOS_STATUS[detalhePeca.status] ?? detalhePeca.status} ·{" "}
                {briefs[detalhePeca.briefId]?.titulo ?? `Brief #${String(detalhePeca.briefId)}`}
              </Typography>

              {/* Ações da máquina (§10) — no TOPO do drawer (logo abaixo do
                  título), para ficarem alcançáveis sem rolagem no mobile
                  (F-UI-1: em 375×667 o bloco antes ficava abaixo do player,
                  prompts e comentários). Só aparece quando a aresta vale no
                  espelho client; o servidor revalida e audita. Regenerar é o
                  acionador UC-01 de peça `falho` (mesmo /geracao/revisao, sem
                  comentário obrigatório). */}
              {(podeAprovar || podeRecusar || podeRegenerar) && (
                <Box
                  data-testid="detalhe-acoes"
                  sx={{
                    display: "flex",
                    gap: 1,
                    flexWrap: "wrap",
                    mb: 1.5,
                    pb: 1,
                    borderBottom: 1,
                    borderColor: "divider",
                  }}
                >
                  {podeAprovar && (
                    <Button
                      size="small"
                      variant="contained"
                      color="success"
                      data-testid="botao-aprovar"
                      disabled={transicionandoId === detalhePeca.id}
                      onClick={() => void aprovarPeca(detalhePeca)}
                    >
                      Aprovar
                    </Button>
                  )}
                  {podeRecusar && (
                    <Button
                      size="small"
                      variant="outlined"
                      color="warning"
                      data-testid="botao-recusar"
                      disabled={transicionandoId === detalhePeca.id}
                      onClick={() => {
                        setErroDetalhe(null)
                        setRecusaModal({ pecaId: detalhePeca.id, texto: "" })
                      }}
                    >
                      Recusar
                    </Button>
                  )}
                  {podeRegenerar && (
                    <Button
                      size="small"
                      variant="outlined"
                      color="error"
                      data-testid="botao-regenerar"
                      disabled={transicionandoId === detalhePeca.id || enviandoRegenerar}
                      onClick={() => {
                        setErroDetalhe(null)
                        setRecusaModal(null)
                        setRegenerarModal({ pecaId: detalhePeca.id, texto: "" })
                      }}
                      sx={{ minHeight: 44, minWidth: 44 }}
                    >
                      Regenerar
                    </Button>
                  )}
                  {!podeAprovar && !podeRecusar && !podeRegenerar ? null : (
                    <Typography variant="caption" color="text.secondary" sx={{ alignSelf: "center" }}>
                      transições auditadas pelo servidor
                    </Typography>
                  )}
                </Box>
              )}

              {erroDetalhe && (
                <Alert
                  severity="error"
                  data-testid="detalhe-erro"
                  onClose={() => setErroDetalhe(null)}
                  sx={{ mb: 1.5 }}
                >
                  {erroDetalhe}
                </Alert>
              )}

              {/* Player do artefato final + thumbnail para arte/carrossel.
                  F-UI-2: src é o object URL dos bytes baixados pela rota
                  autenticada /geracao/pecas/:id/artefato (a coluna guarda a
                  chave do bucket, não URL). A classe (video/audio/imagem)
                  continua decidida pela chave original via classeDoArtefato. */}
              <Box sx={{ mb: 1.5 }} data-testid="detalhe-player">
                {detalheArteUrl && detalheClasse === "video" ? (
                  arteBlobUrl ? (
                    <video
                      controls
                      src={arteBlobUrl}
                      poster={thumbnailUrl ?? undefined}
                      data-testid="detalhe-player-video"
                      style={{ width: "100%", borderRadius: 8, background: "#000" }}
                    />
                  ) : (
                    <Box
                      sx={{
                        height: 180,
                        borderRadius: 1.5,
                        bgcolor: "action.hover",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 1,
                      }}
                      data-testid="detalhe-player-carregando"
                    >
                      {artefatoBlob.carregando ? (
                        <CircularProgress size={20} />
                      ) : (
                        <Typography variant="body2" color="text.secondary">
                          {artefatoBlob.erro ?? "Artefato indisponível."}
                        </Typography>
                      )}
                    </Box>
                  )
                ) : detalheArteUrl && detalheClasse === "audio" ? (
                  arteBlobUrl ? (
                    <audio
                      controls
                      src={arteBlobUrl}
                      data-testid="detalhe-player-audio"
                      style={{ width: "100%" }}
                    />
                  ) : (
                    <Box
                      sx={{
                        height: 180,
                        borderRadius: 1.5,
                        bgcolor: "action.hover",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 1,
                      }}
                      data-testid="detalhe-player-carregando"
                    >
                      {artefatoBlob.carregando ? (
                        <CircularProgress size={20} />
                      ) : (
                        <Typography variant="body2" color="text.secondary">
                          {artefatoBlob.erro ?? "Artefato indisponível."}
                        </Typography>
                      )}
                    </Box>
                  )
                ) : detalheSemArte ? (
                  // Placeholder "sem arte": nunca renderiza <img> com a chave
                  // crua do bucket (imagem quebrada).
                  <Typography variant="body2" color="text.secondary" data-testid="detalhe-player-vazio">
                    Sem arte — esta revisão ainda não tem arte final nem
                    thumbnail; o preview aparece quando o pipeline publicar o
                    artefato.
                  </Typography>
                ) : (
                  // Trilha de imagem: usa os bytes do artefato; se a rota falhar
                  // (ou ainda carregar), degrada para a thumbnail; sem nenhuma
                  // das duas, placeholder.
                  (() => {
                    const srcImagem = arteBlobUrl ?? thumbnailUrl
                    if (!srcImagem) {
                      if (artefatoBlob.carregando || thumbnailBlob.carregando) {
                        return (
                          <Box
                            sx={{
                              height: 180,
                              borderRadius: 1.5,
                              bgcolor: "action.hover",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                            data-testid="detalhe-player-carregando"
                          >
                            <CircularProgress size={20} />
                          </Box>
                        )
                      }
                      return (
                        <Typography
                          variant="body2"
                          color="text.secondary"
                          data-testid="detalhe-player-vazio"
                        >
                          Sem arte — não foi possível carregar o artefato desta
                          revisão pela rota autenticada.
                        </Typography>
                      )
                    }
                    return (
                      <Box
                        component="img"
                        src={srcImagem}
                        alt={`Artefato da peça ${String(detalhePeca.id)}`}
                        data-testid="detalhe-player-imagem"
                        sx={{ width: "100%", borderRadius: 1.5 }}
                      />
                    )
                  })()
                )}
              </Box>

              {/* Downloads do artefato e da thumbnail — mesmos bytes do player,
                  servidos pela rota autenticada (object URL do blob); a chave
                  crua do bucket não é exposta como href. */}
              {(arteBlobUrl || thumbnailUrl) && (
                <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap", mb: 1.5 }} data-testid="detalhe-downloads">
                  {arteBlobUrl && (
                    <Button
                      size="small"
                      variant="outlined"
                      href={arteBlobUrl}
                      download={`peca-${String(detalhePeca.id)}-rev-${String(detalhePeca.rev)}`}
                      data-testid="detalhe-download-artefato"
                    >
                      Baixar artefato
                    </Button>
                  )}
                  {thumbnailUrl && (
                    <Button
                      size="small"
                      variant="outlined"
                      href={thumbnailUrl}
                      download={`peca-${String(detalhePeca.id)}-rev-${String(detalhePeca.rev)}-thumb`}
                      data-testid="detalhe-download-thumbnail"
                    >
                      Baixar thumbnail
                    </Button>
                  )}
                </Box>
              )}

              {/* Prompts por job da rev (CRUD jobs: modelo + custo por etapa) */}
              <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>
                Prompts por job (rev {String(detalhePeca.rev)})
              </Typography>
              <Box data-testid="detalhe-prompts" sx={{ mb: 1.5 }}>
                {detalheJobs.length === 0 ? (
                  <Typography variant="body2" color="text.secondary">
                    Nenhum job registrado para esta revisão.
                  </Typography>
                ) : (
                  detalheJobs.map((job) => {
                    const promptExibido = job.promptFinal ?? job.prompt ?? null
                    return (
                      <Paper
                        key={job.id}
                        variant="outlined"
                        data-testid={`detalhe-job-${String(job.id)}`}
                        sx={{ p: 1, mb: 0.75 }}
                      >
                        <Box sx={{ display: "flex", gap: 0.75, alignItems: "center", flexWrap: "wrap" }}>
                          <Chip size="small" label={job.tipo ?? "job"} sx={{ height: 18, fontSize: 11 }} />
                          <Typography
                            variant="caption"
                            data-testid={`detalhe-job-modelo-${String(job.id)}`}
                            sx={{ fontFamily: "monospace" }}
                          >
                            {job.modelo ?? "—"}
                          </Typography>
                          <Box sx={{ flex: 1 }} />
                          <Typography variant="caption" sx={{ fontFamily: "monospace" }}>
                            {moedaBRL(job.custoRealCentavos) ?? moedaBRL(job.custoEstimadoCentavos) ?? "—"}
                          </Typography>
                        </Box>
                        {promptExibido ? (
                          <Typography
                            variant="caption"
                            component="p"
                            data-testid={`detalhe-job-prompt-${String(job.id)}`}
                            sx={{
                              display: "block",
                              mt: 0.5,
                              whiteSpace: "pre-wrap",
                              wordBreak: "break-word",
                              color: "text.secondary",
                              fontFamily: "monospace",
                            }}
                          >
                            {promptExibido}
                          </Typography>
                        ) : (
                          <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5 }}>
                            sem prompt registrado
                          </Typography>
                        )}
                      </Paper>
                    )
                  })
                )}
              </Box>

              {/* Histórico de revisões: linhagem por brief/pecaOrigemId */}
              <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>
                Histórico de revisões
              </Typography>
              <Box data-testid="detalhe-revisoes" sx={{ mb: 1.5 }}>
                {detalheLinhagem.map((rev) => {
                  const jobsRev =
                    jobsPorChave.get(`${String(rev.briefId)}:${String(rev.rev)}`) ?? []
                  const atual = rev.id === detalhePeca.id
                  return (
                    <Box
                      key={rev.id}
                      data-testid={`detalhe-revisao-${String(rev.id)}`}
                      onClick={() => void aoAbrirDetalhe(rev)}
                      sx={{
                        display: "flex",
                        gap: 0.75,
                        alignItems: "center",
                        py: 0.5,
                        borderTop: "1px solid",
                        borderColor: "divider",
                        cursor: "pointer",
                        bgcolor: atual ? "action.selected" : "transparent",
                      }}
                    >
                      <Chip
                        size="small"
                        variant={atual ? "filled" : "outlined"}
                        label={`rev ${String(rev.rev)}`}
                        sx={{ height: 18, fontSize: 11, fontFamily: "monospace" }}
                      />
                      <Typography variant="caption" data-testid={`detalhe-revisao-status-${String(rev.id)}`}>
                        {ROTULOS_STATUS[rev.status] ?? rev.status}
                      </Typography>
                      {rev.pecaOrigemId != null ? (
                        <Typography variant="caption" color="text.secondary">
                          origem #{String(rev.pecaOrigemId)}
                        </Typography>
                      ) : null}
                      <Box sx={{ flex: 1 }} />
                      <Typography
                        variant="caption"
                        data-testid={`detalhe-revisao-data-${String(rev.id)}`}
                        color="text.secondary"
                      >
                        {dataDaRevisao(jobsRev) ?? "—"}
                      </Typography>
                      <Typography variant="caption" data-testid={`detalhe-revisao-custo-${String(rev.id)}`} sx={{ fontFamily: "monospace" }}>
                        {moedaBRL(custoRealDaPeca(jobsRev)) ?? "—"}
                      </Typography>
                    </Box>
                  )
                })}
              </Box>

              {/* Jobs e custo consolidado do brief (GET /geracao/status) */}
              {detalheCarregando ? (
                <CircularProgress size={18} data-testid="detalhe-loading" />
              ) : detalheConsolidado ? (
                <Box data-testid="detalhe-consolidado" sx={{ mb: 1.5 }}>
                  <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>
                    Jobs e custo (por brief)
                  </Typography>
                  <Typography variant="body2" sx={{ mb: 0.5 }}>
                    Custo acumulado: {moedaBRL(detalheConsolidado.custo?.acumuladoCentavos) ?? "—"}
                  </Typography>
                  {detalheConsolidado.jobs.length === 0 ? (
                    <Typography variant="body2" color="text.secondary">
                      Nenhum job registrado para este brief.
                    </Typography>
                  ) : (
                    detalheConsolidado.jobs.map((job) => (
                      <Box
                        key={job.id}
                        sx={{
                          display: "flex",
                          gap: 0.75,
                          alignItems: "center",
                          py: 0.4,
                          borderTop: "1px solid",
                          borderColor: "divider",
                        }}
                      >
                        <Typography variant="body2" sx={{ minWidth: 0, flex: 1 }}>
                          {job.tipo ?? "job"} · {job.status}
                        </Typography>
                        <Typography variant="caption" sx={{ fontFamily: "monospace" }}>
                          {moedaBRL(job.custoRealCentavos) ?? "—"}
                        </Typography>
                      </Box>
                    ))
                  )}
                </Box>
              ) : (
                <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
                  Sem dados consolidados de geração para esta peça.
                </Typography>
              )}

              {/* Comentários (CRUD comentarios_peca — autor da sessão, criadoEm
                  do defaultNow do schema; lista relida do banco após criar) */}
              <Divider sx={{ my: 1 }} />
              <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>
                Comentários
              </Typography>
              {detalheComentariosCarregando ? (
                <CircularProgress size={16} data-testid="comentarios-loading" />
              ) : null}
              <Box data-testid="detalhe-comentarios" sx={{ mb: 1 }}>
                {!detalheComentariosCarregando && detalheComentarios.length === 0 ? (
                  <Typography variant="body2" color="text.secondary">
                    Sem comentários nesta peça.
                  </Typography>
                ) : (
                  detalheComentarios.map((c) => (
                    <Paper
                      key={c.id}
                      variant="outlined"
                      data-testid={`comentario-item-${String(c.id)}`}
                      sx={{ p: 1, mb: 0.75 }}
                    >
                      <Box sx={{ display: "flex", gap: 0.75, alignItems: "baseline" }}>
                        <Typography variant="caption" sx={{ fontWeight: 700 }}>
                          {c.autor}
                        </Typography>
                        <Box sx={{ flex: 1 }} />
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          data-testid={`comentario-data-${String(c.id)}`}
                        >
                          {formatarCriadoEm(c.criadoEm)}
                        </Typography>
                      </Box>
                      <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", mt: 0.25 }}>
                        {c.texto}
                      </Typography>
                    </Paper>
                  ))
                )}
              </Box>
              <TextField
                fullWidth
                size="small"
                multiline
                minRows={2}
                placeholder="Escreva um comentário…"
                value={novoComentario}
                onChange={(evento) => setNovoComentario(evento.target.value)}
                sx={{ mb: 0.75 }}
              />
              <Box sx={{ display: "flex", gap: 1, alignItems: "center", mb: 1.5 }}>
                <Button
                  size="small"
                  variant="contained"
                  data-testid="botao-enviar-comentario"
                  disabled={enviandoComentario || novoComentario.trim().length === 0}
                  onClick={() => void enviarComentario()}
                >
                  Comentar
                </Button>
                {enviandoComentario ? <CircularProgress size={16} /> : null}
              </Box>

            </>
          ) : (
            <Typography variant="body2">Peça não encontrada.</Typography>
          )}
        </Box>
      </Drawer>

      {/* Modal de recusa: comentário obrigatório → POST /geracao/revisao
          (rev+1 com instrução injetada; a rev atual nunca é sobrescrita). */}
      {recusaModal ? (
        <Dialog open onClose={() => setRecusaModal(null)} maxWidth="xs" fullWidth>
          <DialogTitle data-testid="recusa-modal-titulo">
            Recusar peça {String(recusaModal.pecaId)}
          </DialogTitle>
          <DialogContent>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
              O comentário vira a instrução de correção da próxima revisão
              (rev+1 via <code>POST /geracao/revisao</code>). A rev atual permanece
              intacta no histórico.
            </Typography>
            <TextField
              fullWidth
              size="small"
              multiline
              minRows={3}
              autoFocus
              placeholder="O que precisa mudar? (obrigatório)"
              value={recusaModal.texto}
              onChange={(evento) =>
                setRecusaModal((atual) =>
                  atual ? { ...atual, texto: evento.target.value } : atual,
                )
              }
            />
          </DialogContent>
          <DialogActions>
            <Button size="small" onClick={() => setRecusaModal(null)} data-testid="botao-cancelar-recusa">
              Cancelar
            </Button>
            <Button
              size="small"
              variant="contained"
              color="warning"
              data-testid="botao-confirmar-recusa"
              disabled={recusaModal.texto.trim().length === 0 || enviandoRecusa}
              onClick={() => void enviarRecusa()}
            >
              Recusar e gerar rev+1
            </Button>
          </DialogActions>
        </Dialog>
      ) : null}

      {/* Modal de regeneração (peça `falho`): comentário OPCIONAL — vazio é
          "retry sem alteração"; preenchido vira instrução de correção na
          rev+1. Mesmo `POST /geracao/revisao` da recusa, sem a validação
          obrigatória de comentário (a rev origem `falho` permanece intacta). */}
      {regenerarModal ? (
        <Dialog open onClose={() => setRegenerarModal(null)} maxWidth="xs" fullWidth>
          <DialogTitle data-testid="regenerar-modal-titulo">
            Regenerar peça {String(regenerarModal.pecaId)}
          </DialogTitle>
          <DialogContent>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
              Nova tentativa via <code>POST /geracao/revisao</code> (rev+1 na linhagem; a rev
              falha permanece no histórico). Deixe o comentário vazio para retry sem alteração,
              ou escreva uma instrução de correção para a próxima revisão.
            </Typography>
            <TextField
              fullWidth
              size="small"
              multiline
              minRows={3}
              autoFocus
              placeholder="Instrução de correção (opcional — vazio = retry sem alteração)"
              value={regenerarModal.texto}
              onChange={(evento) =>
                setRegenerarModal((atual) =>
                  atual ? { ...atual, texto: evento.target.value } : atual,
                )
              }
            />
          </DialogContent>
          <DialogActions>
            <Button
              size="small"
              onClick={() => setRegenerarModal(null)}
              data-testid="botao-cancelar-regenerar"
              sx={{ minHeight: 44, minWidth: 44 }}
            >
              Cancelar
            </Button>
            <Button
              size="small"
              variant="contained"
              color="error"
              data-testid="botao-confirmar-regenerar"
              disabled={enviandoRegenerar}
              onClick={() => void enviarRegenerar()}
              sx={{ minHeight: 44, minWidth: 44 }}
            >
              Gerar rev+1
            </Button>
          </DialogActions>
        </Dialog>
      ) : null}
    </Box>
  )
}

// ============================================================================
// COLUNA
// ============================================================================

interface ColunaProps {
  status: StatusPeca
  pecas: PecaRow[]
  arrastandoDe: StatusPeca | null
  ocupado: boolean
  briefs: Record<number, BriefRow>
  nomesAgente: Record<number, string>
  resumoDaPeca: (peca: PecaRow) => { modelo: string | null; custoCentavos: number | null; tempo: string }
  onInicioArraste: (peca: PecaRow, evento: ReactDragEvent<HTMLDivElement>) => void
  onFimArraste: () => void
  onPassarSobre: (evento: ReactDragEvent<HTMLDivElement>, destino: StatusPeca) => void
  onSoltar: (destino: StatusPeca) => void
  onAbrirDetalhe: (peca: PecaRow) => void
  /** Coluna do raio de exceções (estilo sóbrio). */
  excecao?: boolean
}

function Coluna({
  status,
  pecas,
  arrastandoDe,
  ocupado,
  briefs,
  nomesAgente,
  resumoDaPeca,
  onInicioArraste,
  onFimArraste,
  onPassarSobre,
  onSoltar,
  onAbrirDetalhe,
  excecao = false,
}: ColunaProps) {
  const alvo = arrastandoDe != null && arrastandoDe !== status
  return (
    <Box
      data-testid={`kanban-coluna-${status}`}
      onDragOver={(evento) => onPassarSobre(evento, status)}
      onDrop={(evento) => {
        evento.preventDefault()
        onSoltar(status)
      }}
      sx={{
        flex: "1 0 232px",
        width: 232,
        minWidth: 232,
        p: 1,
        borderRadius: 2,
        bgcolor: excecao ? "action.hover" : "background.paper",
        border: "1px solid",
        borderColor: alvo ? "primary.main" : "divider",
        borderStyle: alvo ? "dashed" : "solid",
        maxHeight: "70vh",
        overflowY: "auto",
      }}
    >
      <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, mb: 1 }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
          {ROTULOS_STATUS[status]}
        </Typography>
        <Chip
          size="small"
          label={String(pecas.length)}
          data-testid={`coluna-contagem-${status}`}
          sx={{ height: 18, fontSize: 11 }}
        />
      </Box>
      {pecas.length === 0 ? (
        <Typography variant="caption" color="text.secondary" sx={{ display: "block", px: 0.5 }}>
          vazio
        </Typography>
      ) : (
        pecas.map((peca) => {
          const brief = briefs[peca.briefId]
          const nomeAgente = brief?.agenteId != null ? (nomesAgente[brief.agenteId] ?? null) : null
          return (
            <PecaCard
              key={`${String(peca.id)}:${String(peca.rev)}`}
              peca={peca}
              brief={brief}
              nomeAgente={nomeAgente}
              resumo={resumoDaPeca(peca)}
              ocupado={ocupado}
              onArrastarInicio={onInicioArraste}
              onArrastarFim={onFimArraste}
              onAbrirDetalhe={onAbrirDetalhe}
            />
          )
        })
      )}
    </Box>
  )
}

export default ProducaoScreen
