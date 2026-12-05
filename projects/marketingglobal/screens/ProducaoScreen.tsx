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
 * - Clique no card abre o detalhe (sequeência 4): aqui o drawer é o ponto de
 *   integração; os dados consolidados (`GET /geracao/status?briefId=`) já são
 *   lidos ao abrir, como especificado.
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
  Divider,
  Drawer,
  Paper,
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
  falha_publish: "Falha publish",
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
        try {
          const briefAtualizado = await bundle.http.request<BriefRow>(
            "GET",
            `${prefixo}/briefs/${String(peca.briefId)}`,
            { auth: "access" },
          )
          if (briefAtualizado?.id != null) {
            setBriefs((atual) => ({ ...atual, [Number(briefAtualizado.id)]: briefAtualizado }))
          }
        } catch {
          /* chip defasado é cosmético; a próxima carga conserta */
        }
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
    [bundle, arrastando, transicionandoId, pecas, prefixo],
  )

  const aoPassarSobre = useCallback(
    (evento: ReactDragEvent<HTMLDivElement>, destino: StatusPeca) => {
      if (!arrastando || arrastando.de === destino) return
      evento.preventDefault()
      if (evento.dataTransfer) evento.dataTransfer.dropEffect = "move"
    },
    [arrastando],
  )

  // ---- Detalhe (seq 4): abre com dados consolidados de jobs/custos ---------

  const aoAbrirDetalhe = useCallback(
    async (peca: PecaRow) => {
      if (!bundle) return
      setDetalheId(peca.id)
      setDetalheCarregando(true)
      setDetalheConsolidado(null)
      try {
        const consolidado = await bundle.http.request<StatusConsolidado>(
          "GET",
          "/geracao/status",
          { query: { briefId: peca.briefId }, auth: "access" },
        )
        setDetalheConsolidado(consolidado)
      } catch {
        // Detalhe degradado: mostra o que o card já tem; a seq 4 aprofunda.
        setDetalheConsolidado(null)
      } finally {
        setDetalheCarregando(false)
      }
    },
    [bundle],
  )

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

      {/* Detalhe da peça (seção 4 do plano) — ponto de entrada + dados
          consolidados de jobs/custos já carregados daqui. */}
      <Drawer
        anchor="right"
        open={detalheId != null}
        onClose={() => setDetalheId(null)}
        data-testid="detalhe-drawer"
      >
        <Box sx={{ width: { xs: "100%", sm: 420 }, p: 2, minWidth: 280 }}>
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
              {detalhePeca.thumbnailUrl ? (
                <Box
                  component="img"
                  src={detalhePeca.thumbnailUrl}
                  alt={`Thumbnail da peça ${String(detalhePeca.id)}`}
                  sx={{ width: "100%", borderRadius: 1.5, mb: 1.5 }}
                />
              ) : null}
              {detalheCarregando ? (
                <CircularProgress size={18} data-testid="detalhe-loading" />
              ) : detalheConsolidado ? (
                <Box data-testid="detalhe-consolidado">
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
                <Typography variant="body2" color="text.secondary">
                  Sem dados consolidados de geração para esta peça.
                </Typography>
              )}
              <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 2 }}>
                Player, histórico de revisões e comentários (FR-03.3) são a próxima etapa do
                painel — esta é a entrada do detalhe.
              </Typography>
            </>
          ) : (
            <Typography variant="body2">Peça não encontrada.</Typography>
          )}
        </Box>
      </Drawer>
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
