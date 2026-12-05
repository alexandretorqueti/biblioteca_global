/**
 * AprovacaoScreen — gate humano `/aprovacao` (macro #11, subtarefa 6 —
 * UC-03; REQ-F-016 a REQ-F-019, REQ-NF-002/006).
 *
 * Tela de aprovação mobile-first (≤640px coluna única, barra de ação fixa
 * no rodapé, alvos de toque ≥44px, sem scroll horizontal). Meta: 8 peças
 * aprovadas em ≤3 interações (abrir → selecionar → aprovar), 1 chamada.
 *
 * Regras desta tela (a máquina de estados §10 vive no back — nada aqui
 * decide estado local):
 * - Lista peças do gate via CRUD genérico do escopo (`pecas` com
 *   `status=pronta` e `status=em_revisao` — os dois estados aceitos por
 *   `ESTADOS_GATE` de apps/api/src/modules/aprovacao/).
 * - Cartão FR-03.2: preview (`thumbnailUrl`, placeholder por formato),
 *   formato, `rev`, custo (custo_real dos jobs da peça por briefId+rev —
 *   MESMA regra do kanban), brief pai (título + chip de status) e estado do
 *   auto-publish (chip quando liberada; switch visível SOMENTE para admin).
 * - Multisseleção: checkbox por cartão + "Selecionar todas"; tocar no
 *   cartão também seleciona (alvo grande).
 * - "Aprovar selecionadas (N)" → UM clique → `POST /aprovacao/aprovar
 *   {pecasIds}` (all-or-nothing no back): sucesso ⇒ feedback peça a peça
 *   (N aprovações, N logs); 409 ⇒ lista as peças inválidas com o estado
 *   real (nada foi escrito) e a tela relê.
 * - "Recusar" (por peça) → modal com textarea OBRIGATÓRIA: confirmar fica
 *   desabilitado enquanto vazia (com erro explicativo) e o 400 do back é
 *   refletido dentro do modal. Sucesso ⇒ feedback com a derivada `rev+1`
 *   criada e o job de regeneração enfileirado.
 * - Auto-publish (REQ-F-019): `POST /aprovacao/auto-publish {pecaId, ativo}`
 *   é admin-only; a dupla confirmação é DA UI (2 passos para LIGAR — o back
 *   trata o booleano como segunda barreira). O switch nunca muda antes do
 *   servidor confirmar (sem otimista); toda alteração é auditada no back.
 * - Sem polling: botão "Atualizar" (mesmo padrão do kanban/dashboard).
 * - UI: somente `@biblioteca-global/ui` + MUI; nenhum componente paralelo.
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import type { ReactNode } from "react"
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Paper,
  Stack,
  Switch,
  TextField,
  Typography,
} from "@mui/material"
import ImageOutlinedIcon from "@mui/icons-material/ImageOutlined"
import PlayArrowOutlinedIcon from "@mui/icons-material/PlayArrowOutlined"
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded"
import ViewCarouselOutlinedIcon from "@mui/icons-material/ViewCarouselOutlined"
import type { CustomScreenComponent } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-aprovacao"

/** Fallback de prefixo CRUD (o slug real vem da sessão autenticada). */
const SLUG = "marketingglobal"

/** Mesma janela de leitura do kanban: pageSize 100, até 10 páginas. */
const PAGINA_TAM = 100
const PAGINAS_MAX = 10

/** Estados aceitos pelo gate (espelho de `ESTADOS_GATE` do back). */
type StatusGate = "pronta" | "em_revisao"

// ============================================================================
// Tipos das linhas (camelCase do CRUD genérico — espelho do schema.ts)
// ============================================================================

interface PecaRow {
  id: number
  briefId: number
  rev: number
  formato: string
  status: StatusGate | string
  thumbnailUrl: string | null
  artefinalUrl: string | null
  autoPublishAllowed: boolean | null
}

interface BriefRow {
  id: number
  titulo: string
  status: string | null
}

interface JobRow {
  id: number
  briefId: number | null
  rev: number | null
  custoRealCentavos: number | null
}

interface Paginacao<T> {
  items?: T[]
  total?: number
}

/** Respostas do fachada `/api/aprovacao/*` (contrato do back). */
interface ResultadoAprovacao {
  aprovadas: number
  pecaIds: number[]
}

interface ResultadoRecusa {
  pecaOriginalId: number
  pecaDerivadaId: number
  revAnterior: number
  novaRev: number
  jobId: number | null
}

interface ResultadoAutoPublish {
  pecaId: number
  autoPublishAllowed: boolean
}

// ============================================================================
// Rótulos e helpers de exibição (mesmo padrão do kanban — sem conta local)
// ============================================================================

const ROTULO_FORMATO: Record<string, string> = {
  arte: "Arte",
  video_30s: "Vídeo 30s",
  video_60s: "Vídeo 60s",
  short: "Short",
  carrossel: "Carrossel",
}

const ROTULO_STATUS_GATE: Record<string, string> = {
  pronta: "Pronta",
  em_revisao: "Em revisão",
}

/** Status de brief pai (chip informativo — mesmos valores do kanban). */
const ROTULO_STATUS_BRIEF: Record<string, string> = {
  rascunho: "Rascunho",
  aprovado_geracao: "Aprovado (geração)",
  em_producao: "Em produção",
  concluido: "Concluído",
  cancelado: "Cancelado",
}

const FORMATO_MOEDA = new Intl.NumberFormat("pt-BR", {
  style: "currency",
  currency: "BRL",
})

/** Centavos → "R$ X,XX"; `null` quando nada registrado (honesto: não inventa). */
function moedaBRL(centavos: number | null | undefined): string | null {
  if (typeof centavos !== "number" || !Number.isFinite(centavos)) return null
  return FORMATO_MOEDA.format(centavos / 100)
}

/** Custo real da peça = soma do custoReal dos jobs da (brief, rev) — regra do kanban. */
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

/** Mensagem legível de erro vinda do ApiClientError (details.motivo tem prioridade). */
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
    const status = (bruto as { status?: unknown }).status
    if (typeof status === "number") {
      if (status === 403) return "Somente admin pode alterar auto-publish (403)."
      return `A API respondeu ${String(status)}.`
    }
  }
  return "Erro inesperado ao falar com a API."
}

/** Peças inválidas do 409 de lote: `details.invalidas = [{id, status}]`. */
function invalidasDoErro(erro: unknown): Array<{ id: number; status: string }> {
  if (erro && typeof erro === "object") {
    const d = (erro as { details?: unknown }).details
    if (d && typeof d === "object") {
      const lista = (d as { invalidas?: unknown }).invalidas
      if (Array.isArray(lista)) {
        return lista
          .filter(
            (item): item is { id: number; status: string } =>
              item != null &&
              typeof (item as { id?: unknown }).id === "number" &&
              typeof (item as { status?: unknown }).status === "string",
          )
          .map((item) => ({ id: item.id, status: item.status }))
      }
    }
  }
  return []
}

// ============================================================================
// Estado de feedback / modais
// ============================================================================

interface Feedback {
  tipo: "ok" | "erro" | "info"
  titulo: string
  /** Uma linha por peça — feedback peça a peça (UC-03). */
  linhas: string[]
}

interface ModalRecusaState {
  pecaId: number
  texto: string
  /** Erro refletido do back (400 comentário / 409 estado) sem fechar o modal. */
  erro: string | null
}

interface ConfirmAutoPublishState {
  pecaId: number
  ativo: boolean
  /** Dupla confirmação (2 passos) só para LIGAR; desligar confirma em 1. */
  passo: 1 | 2
}

// ============================================================================
// Subcomponentes
// ============================================================================

/** Preview da peça: thumbnail, senão placeholder por formato (padrão kanban). */
function PreviewPeca({ peca }: { peca: PecaRow }) {
  if (peca.thumbnailUrl) {
    return (
      <Box
        component="img"
        src={peca.thumbnailUrl}
        alt=""
        data-testid={`card-preview-${String(peca.id)}`}
        sx={{
          width: 72,
          height: 72,
          borderRadius: 1,
          objectFit: "cover",
          flex: "0 0 auto",
          border: 1,
          borderColor: "divider",
        }}
      />
    )
  }
  const icone =
    peca.formato === "carrossel" ? (
      <ViewCarouselOutlinedIcon fontSize="small" />
    ) : peca.formato === "arte" ? (
      <ImageOutlinedIcon fontSize="small" />
    ) : (
      <PlayArrowOutlinedIcon fontSize="small" />
    )
  return (
    <Box
      data-testid={`card-preview-${String(peca.id)}`}
      sx={{
        width: 72,
        height: 72,
        borderRadius: 1,
        flex: "0 0 auto",
        display: "grid",
        placeItems: "center",
        color: "text.secondary",
        bgcolor: "action.hover",
      }}
    >
      {icone}
    </Box>
  )
}

interface CartaoPecaProps {
  peca: PecaRow
  brief: BriefRow | undefined
  custoCentavos: number | null
  selecionada: boolean
  ocupada: boolean
  admin: boolean
  onToggleSelecao: (id: number) => void
  onRecusar: (id: number) => void
  onAutoPublish: (id: number, ativo: boolean) => void
}

/** Cartão da peça — mobile-first: toque no cartão seleciona; ações param aqui. */
function CartaoPeca({
  peca,
  brief,
  custoCentavos,
  selecionada,
  ocupada,
  admin,
  onToggleSelecao,
  onRecusar,
  onAutoPublish,
}: CartaoPecaProps) {
  return (
    <Paper
      data-testid={`cartao-peca-${String(peca.id)}`}
      onClick={() => onToggleSelecao(peca.id)}
      variant="outlined"
      sx={{
        p: 1.25,
        cursor: "pointer",
        borderWidth: 1,
        borderColor: selecionada ? "primary.main" : "divider",
        bgcolor: selecionada ? "primary.50" : "background.paper",
        display: "flex",
        alignItems: "center",
        gap: 1,
        minHeight: 44,
        width: "100%",
        boxSizing: "border-box",
        overflow: "hidden",
      }}
    >
      {/* stopPropagation: clique no checkbox não duplica o toggle do cartão */}
      <Box onClick={(e) => e.stopPropagation()} sx={{ flex: "0 0 auto", display: "flex" }}>
        <Checkbox
          data-testid={`checkbox-peca-${String(peca.id)}`}
          checked={selecionada}
          disabled={ocupada}
          onChange={() => onToggleSelecao(peca.id)}
          inputProps={{ "aria-label": `Selecionar peça ${String(peca.id)}` }}
          sx={{ p: 1, "& .MuiSvgIcon-root": { fontSize: 24 } }}
        />
      </Box>

      <PreviewPeca peca={peca} />

      <Box sx={{ minWidth: 0, flex: "1 1 auto" }}>
        <Stack direction="row" spacing={0.75} alignItems="center" sx={{ flexWrap: "wrap", rowGap: 0.5 }}>
          <Typography variant="subtitle2" noWrap sx={{ fontWeight: 700 }}>
            {ROTULO_FORMATO[peca.formato] ?? peca.formato}
          </Typography>
          <Chip size="small" label={`rev ${String(peca.rev)}`} data-testid={`card-rev-${String(peca.id)}`} />
          <Chip
            size="small"
            data-testid={`card-status-${String(peca.id)}`}
            color={peca.status === "pronta" ? "success" : "info"}
            variant="outlined"
            label={ROTULO_STATUS_GATE[peca.status] ?? peca.status}
          />
          {admin ? null : peca.autoPublishAllowed === true ? (
            <Chip size="small" color="warning" variant="outlined" label="auto-publish" />
          ) : null}
        </Stack>
        <Typography variant="body2" noWrap data-testid={`card-brief-${String(peca.id)}`} sx={{ color: "text.secondary" }}>
          {brief ? `Brief: ${brief.titulo}` : `Brief #${String(peca.briefId)}`}
          {brief?.status ? ` · ${ROTULO_STATUS_BRIEF[brief.status] ?? brief.status}` : ""}
        </Typography>
        <Typography variant="caption" data-testid={`card-custo-${String(peca.id)}`} sx={{ color: "text.secondary" }}>
          Custo: {moedaBRL(custoCentavos) ?? "—"}
        </Typography>
      </Box>

      <Stack spacing={0.5} alignItems="flex-end" sx={{ flex: "0 0 auto" }} onClick={(e) => e.stopPropagation()}>
        <Button
          size="small"
          color="warning"
          variant="outlined"
          data-testid={`botao-recusar-${String(peca.id)}`}
          disabled={ocupada}
          onClick={() => onRecusar(peca.id)}
          sx={{ minHeight: 44, minWidth: 44 }}
        >
          Recusar
        </Button>
        {admin ? (
          <Stack direction="row" spacing={0.5} alignItems="center">
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
              auto-publish
            </Typography>
            <Switch
              size="medium"
              edge="end"
              data-testid={`switch-auto-publish-${String(peca.id)}`}
              checked={peca.autoPublishAllowed === true}
              disabled={ocupada}
              onChange={() => onAutoPublish(peca.id, !(peca.autoPublishAllowed === true))}
              inputProps={{ "aria-label": `Auto-publish da peça ${String(peca.id)}` }}
              sx={{ m: 0, p: 0.75, minHeight: 44, minWidth: 44 }}
            />
          </Stack>
        ) : null}
      </Stack>
    </Paper>
  )
}

// ============================================================================
// TELA
// ============================================================================

const AprovacaoScreen: CustomScreenComponent = function AprovacaoScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`
  /** REQ-F-019: switch auto-publish visível apenas para admin do projeto. */
  const ehAdmin = auth?.projeto?.perfil === "admin"

  const [pecas, setPecas] = useState<PecaRow[]>([])
  const [briefs, setBriefs] = useState<Record<number, BriefRow>>({})
  const [jobs, setJobs] = useState<JobRow[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)

  const [selecionadas, setSelecionadas] = useState<Set<number>>(new Set())
  const [rodandoLote, setRodandoLote] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)

  const [modalRecusa, setModalRecusa] = useState<ModalRecusaState | null>(null)
  const [enviandoRecusa, setEnviandoRecusa] = useState(false)

  const [confirmAuto, setConfirmAuto] = useState<ConfirmAutoPublishState | null>(null)
  const [enviandoAuto, setEnviandoAuto] = useState(false)

  // ---- Carga (CRUD genérico do escopo, filtrado no gate) -------------------

  const listar = useCallback(
    async <T,>(recurso: string, filtros?: Record<string, string>): Promise<T[]> => {
      if (!bundle) return []
      const acumulo: T[] = []
      for (let pagina = 1; pagina <= PAGINAS_MAX; pagina++) {
        const resposta = await bundle.http.request<Paginacao<T>>(
          "GET",
          `${prefixo}/${recurso}`,
          { query: { page: pagina, pageSize: PAGINA_TAM, ...(filtros ?? {}) }, auth: "access" },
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
      setErroCarga("Sessão indisponível — faça login para usar a tela de aprovação.")
      return
    }
    setCarregando(true)
    setErroCarga(null)
    try {
      const [listaPronta, listaRevisao, listaBriefs, listaJobs] = await Promise.all([
        listar<PecaRow>("pecas", { status: "pronta" }),
        listar<PecaRow>("pecas", { status: "em_revisao" }),
        listar<BriefRow>("briefs"),
        listar<JobRow>("jobs"),
      ])
      const doGate = [...listaPronta, ...listaRevisao].filter(
        (p) => p.status === "pronta" || p.status === "em_revisao",
      )
      // Mais recentes primeiro (ordem estável para o toque no celular).
      doGate.sort((a, b) => Number(b.id) - Number(a.id))
      setPecas(doGate)
      setBriefs(Object.fromEntries(listaBriefs.map((b) => [Number(b.id), b])))
      setJobs(listaJobs)
      // IDs que saíram do gate não ficam "fantasma" na seleção.
      setSelecionadas((atual) => {
        const visiveis = new Set(doGate.map((p) => Number(p.id)))
        return new Set([...atual].filter((id) => visiveis.has(id)))
      })
    } catch (erro) {
      setErroCarga(textoDoErro(erro))
    } finally {
      setCarregando(false)
    }
  }, [bundle, listar])

  useEffect(() => {
    void carregar()
  }, [carregar])

  // ---- Derivados ------------------------------------------------------------

  const jobsPorChave = useMemo(() => {
    const mapa = new Map<string, JobRow[]>()
    for (const j of jobs) {
      if (typeof j.briefId !== "number") continue
      const chave = `${String(j.briefId)}:${String(j.rev ?? 1)}`
      const lista = mapa.get(chave)
      if (lista) lista.push(j)
      else mapa.set(chave, [j])
    }
    return mapa
  }, [jobs])

  const custoDaPeca = useCallback(
    (peca: PecaRow): number | null =>
      custoRealDaPeca(jobsPorChave.get(`${String(peca.briefId)}:${String(peca.rev)}`) ?? []),
    [jobsPorChave],
  )

  const idsVisiveis = useMemo(() => pecas.map((p) => Number(p.id)), [pecas])
  const todasSelecionadas = idsVisiveis.length > 0 && idsVisiveis.every((id) => selecionadas.has(id))
  const nSelecionadas = selecionadas.size

  const alternarSelecao = useCallback((id: number) => {
    setSelecionadas((atual) => {
      const proximo = new Set(atual)
      if (proximo.has(id)) proximo.delete(id)
      else proximo.add(id)
      return proximo
    })
  }, [])

  const alternarTodas = useCallback(() => {
    setSelecionadas((atual) => (atual.size > 0 ? new Set() : new Set(idsVisiveis)))
  }, [idsVisiveis])

  // ---- Aprovação em lote (UC-03: 1 clique → 1 chamada → N logs) ------------

  const aprovarSelecionadas = useCallback(async () => {
    if (!bundle || rodandoLote) return
    const ids = [...selecionadas]
    if (ids.length === 0) return
    setRodandoLote(true)
    setFeedback(null)
    try {
      const resultado = await bundle.http.request<ResultadoAprovacao>(
        "POST",
        "/aprovacao/aprovar",
        { body: { pecasIds: ids }, auth: "access" },
      )
      setFeedback({
        tipo: "ok",
        titulo: `${String(resultado.aprovadas)} peça(s) aprovada(s) em 1 lote — um log por peça no audit_log.`,
        linhas: (resultado.pecaIds ?? []).map((id) => `Peça #${String(id)} — aprovada`),
      })
      setSelecionadas(new Set())
      await carregar()
    } catch (erro) {
      const invalidas = invalidasDoErro(erro)
      setFeedback({
        tipo: "erro",
        titulo: invalidas.length > 0
          ? "Lote não aplicado: peça(s) fora do gate. Nada foi escrito (all-or-nothing) — a lista foi relida."
          : `Aprovação falhou: ${textoDoErro(erro)}`,
        linhas: invalidas.map((i) => `Peça #${String(i.id)} — estado atual: ${i.status}`),
      })
      setSelecionadas(new Set())
      await carregar()
    } finally {
      setRodandoLote(false)
    }
  }, [bundle, carregar, rodandoLote, selecionadas])

  // ---- Recusa com comentário (rev+1 instruída pelo back) -------------------

  const enviarRecusa = useCallback(async () => {
    if (!bundle || modalRecusa == null || enviandoRecusa) return
    const comentario = modalRecusa.texto.trim()
    // Barreira da UI: comentário obrigatório (o 400 do back é a barreira dura).
    if (comentario.length === 0) {
      setModalRecusa((atual) =>
        atual
          ? { ...atual, erro: "O comentário é obrigatório: ele vira a instrução de correção da rev+1." }
          : atual,
      )
      return
    }
    setEnviandoRecusa(true)
    try {
      const resultado = await bundle.http.request<ResultadoRecusa>(
        "POST",
        "/aprovacao/recusar",
        { body: { pecaId: modalRecusa.pecaId, comentario }, auth: "access" },
      )
      setFeedback({
        tipo: "info",
        titulo: `Peça #${String(resultado.pecaOriginalId)} recusada — rev ${String(resultado.revAnterior)} cancelada.`,
        linhas: [
          `Derivada criada: peça #${String(resultado.pecaDerivadaId)} (rev ${String(resultado.novaRev)}) com o feedback injetado`,
          resultado.jobId != null
            ? `Job de regeneração enfileirado (job #${String(resultado.jobId)})`
            : "Sem job de regeneração (formato sem cadeia conhecida)",
        ],
      })
      setModalRecusa(null)
      await carregar()
    } catch (erro) {
      // 400 (comentário) / 409 (estado) do back refletidos DENTRO do modal.
      setModalRecusa((atual) => (atual ? { ...atual, erro: textoDoErro(erro) } : atual))
    } finally {
      setEnviandoRecusa(false)
    }
  }, [bundle, carregar, enviandoRecusa, modalRecusa])

  // ---- Auto-publish (REQ-F-019: admin + dupla confirmação da UI) -----------

  const confirmarAutoPublish = useCallback(async () => {
    if (!bundle || confirmAuto == null || enviandoAuto) return
    setEnviandoAuto(true)
    try {
      const resultado = await bundle.http.request<ResultadoAutoPublish>(
        "POST",
        "/aprovacao/auto-publish",
        { body: { pecaId: confirmAuto.pecaId, ativo: confirmAuto.ativo }, auth: "access" },
      )
      // Estado local segue a resposta do servidor (nunca otimista).
      setPecas((atual) =>
        atual.map((p) =>
          Number(p.id) === Number(resultado.pecaId)
            ? { ...p, autoPublishAllowed: resultado.autoPublishAllowed }
            : p,
        ),
      )
      setFeedback({
        tipo: "ok",
        titulo: `Auto-publish da peça #${String(resultado.pecaId)} ${
          resultado.autoPublishAllowed ? "LIBERADO" : "bloqueado"
        } — alteração registrada no audit_log.`,
        linhas: [],
      })
      setConfirmAuto(null)
    } catch (erro) {
      setFeedback({ tipo: "erro", titulo: `Auto-publish não alterado: ${textoDoErro(erro)}`, linhas: [] })
      setConfirmAuto(null)
    } finally {
      setEnviandoAuto(false)
    }
  }, [bundle, confirmAuto, enviandoAuto])

  // ---- Render ----------------------------------------------------------------

  const ocupada = rodandoLote || enviandoAuto

  return (
    <Box
      data-testid="tela-aprovacao"
      sx={{
        maxWidth: 680,
        mx: "auto",
        px: 1.5,
        // Espaço para a barra fixa do rodapé sem esconder o último cartão.
        pb: 12,
        width: "100%",
        boxSizing: "border-box",
        overflowX: "hidden",
      }}
    >
      <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1} sx={{ mb: 0.5 }}>
        <Typography variant="h6" sx={{ fontWeight: 700 }}>
          Aprovação
        </Typography>
        <Button
          size="small"
          startIcon={<RefreshRoundedIcon />}
          onClick={() => void carregar()}
          disabled={carregando || ocupada}
          data-testid="botao-atualizar"
          sx={{ minHeight: 44, minWidth: 44 }}
        >
          Atualizar
        </Button>
      </Stack>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 1.5 }}>
        Peças prontas para o seu OK. Selecione e aprove em lote — cada aprovação gera um registro
        imutável na auditoria. Recusa exige comentário e cria a revisão seguinte.
      </Typography>

      {erroCarga ? (
        <Alert severity="error" sx={{ mb: 1.5 }} data-testid="erro-carga">
          {erroCarga}
        </Alert>
      ) : null}

      {feedback ? (
        <Alert
          severity={
            feedback.tipo === "ok" ? "success" : feedback.tipo === "erro" ? "error" : "info"
          }
          onClose={() => setFeedback(null)}
          sx={{ mb: 1.5 }}
          data-testid="feedback-acao"
        >
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {feedback.titulo}
          </Typography>
          {feedback.linhas.length > 0 ? (
            <Box component="ul" sx={{ m: 0, pl: 2 }}>
              {feedback.linhas.map((linha) => (
                <Typography key={linha} component="li" variant="body2" data-testid="feedback-linha">
                  {linha}
                </Typography>
              ))}
            </Box>
          ) : null}
        </Alert>
      ) : null}

      {carregando ? (
        <Box data-testid="carregando" sx={{ display: "grid", placeItems: "center", py: 6 }}>
          <CircularProgress size={28} />
        </Box>
      ) : pecas.length === 0 ? (
        <Paper variant="outlined" data-testid="vazio-aprovacao" sx={{ p: 3, textAlign: "center" }}>
          <Typography variant="body1" sx={{ fontWeight: 600 }}>
            Nenhuma peça aguardando aprovação
          </Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            Quando uma geração terminar (status <code>pronta</code> ou <code>em_revisao</code>), ela
            aparece aqui.
          </Typography>
        </Paper>
      ) : (
        <>
          <Box
            data-testid="linha-selecionar-todas"
            onClick={alternarTodas}
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 0.5,
              cursor: "pointer",
              minHeight: 44,
              px: 0.5,
              borderRadius: 1,
              bgcolor: "action.hover",
              mb: 1,
            }}
          >
            <Box onClick={(e) => e.stopPropagation()} sx={{ display: "flex" }}>
              <Checkbox
                data-testid="checkbox-selecionar-todas"
                checked={todasSelecionadas}
                indeterminate={!todasSelecionadas && nSelecionadas > 0}
                disabled={ocupada}
                onChange={alternarTodas}
                inputProps={{ "aria-label": "Selecionar todas as peças" }}
                sx={{ p: 1 }}
              />
            </Box>
            <Typography variant="body2" sx={{ fontWeight: 600 }}>
              Selecionar todas
            </Typography>
            <Chip
              size="small"
              data-testid="contador-pecas"
              label={`${String(pecas.length)} peça(s)`}
              sx={{ ml: "auto" }}
            />
          </Box>

          {/* Mobile-first: coluna única sempre (≤640px e acima). */}
          <Stack spacing={1}>
            {pecas.map((peca) => (
              <CartaoPeca
                key={String(peca.id)}
                peca={peca}
                brief={briefs[Number(peca.briefId)]}
                custoCentavos={custoDaPeca(peca)}
                selecionada={selecionadas.has(Number(peca.id))}
                ocupada={ocupada}
                admin={ehAdmin}
                onToggleSelecao={alternarSelecao}
                onRecusar={(id) => {
                  setFeedback(null)
                  setModalRecusa({ pecaId: id, texto: "", erro: null })
                }}
                onAutoPublish={(id, ativo) => {
                  setFeedback(null)
                  setConfirmAuto({ pecaId: id, ativo, passo: 1 })
                }}
              />
            ))}
          </Stack>
        </>
      )}

      {/* Barra de ação FIXA no rodapé: botão lote visível sem rolar (meta <1min). */}
      <Box
        data-testid="barra-acoes"
        sx={{
          position: "fixed",
          left: 0,
          right: 0,
          bottom: 0,
          zIndex: 1300,
          bgcolor: "background.paper",
          borderTop: 1,
          borderColor: "divider",
          px: 1.5,
          py: 1.25,
          pb: "calc(10px + env(safe-area-inset-bottom))",
          width: "100%",
          boxSizing: "border-box",
        }}
      >
        <Stack direction="row" spacing={1} alignItems="center" sx={{ maxWidth: 680, mx: "auto" }}>
          <Typography variant="body2" sx={{ flex: "0 0 auto", color: "text.secondary" }} data-testid="contador-selecionadas">
            {String(nSelecionadas)} selecionada(s)
          </Typography>
          <Button
            fullWidth
            variant="contained"
            color="success"
            data-testid="botao-aprovar-selecionadas"
            disabled={nSelecionadas === 0 || ocupada || !bundle}
            onClick={() => void aprovarSelecionadas()}
            sx={{ minHeight: 48, fontWeight: 700 }}
          >
            {rodandoLote ? "Aprovando…" : `Aprovar selecionadas (${String(nSelecionadas)})`}
          </Button>
        </Stack>
      </Box>

      {/* Modal de recusa: textarea obrigatória (confirm desabilitado vazia). */}
      {modalRecusa ? (
        <Dialog open onClose={() => setModalRecusa(null)} maxWidth="xs" fullWidth>
          <DialogTitle data-testid="recusa-modal-titulo">
            Recusar peça {String(modalRecusa.pecaId)}
          </DialogTitle>
          <DialogContent>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
              O comentário vira a instrução de correção da próxima revisão (rev+1 via{" "}
              <code>POST /aprovacao/recusar</code>). A rev atual é cancelada e permanece no
              histórico.
            </Typography>
            <TextField
              fullWidth
              size="small"
              multiline
              minRows={3}
              autoFocus
              placeholder="O que precisa mudar? (obrigatório)"
              data-testid="recusa-texto"
              value={modalRecusa.texto}
              error={modalRecusa.erro != null}
              helperText={modalRecusa.erro ?? undefined}
              onChange={(evento) =>
                setModalRecusa((atual) =>
                  atual
                    ? { ...atual, texto: evento.target.value, erro: atual.texto !== evento.target.value ? null : atual.erro }
                    : atual,
                )
              }
            />
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setModalRecusa(null)} data-testid="botao-cancelar-recusa" sx={{ minHeight: 44 }}>
              Cancelar
            </Button>
            <Button
              variant="contained"
              color="warning"
              data-testid="botao-confirmar-recusa"
              disabled={modalRecusa.texto.trim().length === 0 || enviandoRecusa}
              onClick={() => void enviarRecusa()}
              sx={{ minHeight: 44 }}
            >
              {enviandoRecusa ? "Enviando…" : "Recusar e gerar rev+1"}
            </Button>
          </DialogActions>
        </Dialog>
      ) : null}

      {/* Auto-publish: dupla confirmação (2 passos) para ligar; admin-only. */}
      {confirmAuto ? (
        <Dialog open onClose={() => setConfirmAuto(null)} maxWidth="xs" fullWidth>
          <DialogTitle data-testid="dialog-auto-publish">
            {confirmAuto.ativo
              ? confirmAuto.passo === 1
                ? `Liberar auto-publish da peça ${String(confirmAuto.pecaId)}?`
                : "Tem certeza?"
              : `Bloquear auto-publish da peça ${String(confirmAuto.pecaId)}?`}
          </DialogTitle>
          <DialogContent>
            <Typography variant="body2" color="text.secondary" data-testid="dialog-auto-publish-corpo">
              {confirmAuto.ativo
                ? confirmAuto.passo === 1
                  ? "Com o auto-publish liberado, esta peça pode ser publicada automaticamente " +
                    "sem nova revisão humana. A liberação é registrada no audit_log (REQ-F-019)."
                  : "Última confirmação: a peça entra na fila de publicação automática. " +
                    "Só admin altera isso, e toda alteração é auditada."
                : "A peça volta a exigir aprovação humana antes de publicar. A alteração é auditada."}
            </Typography>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setConfirmAuto(null)} data-testid="botao-cancelar-auto-publish" sx={{ minHeight: 44 }}>
              Cancelar
            </Button>
            {confirmAuto.ativo && confirmAuto.passo === 1 ? (
              <Button
                variant="contained"
                data-testid="botao-proximo-auto-publish"
                onClick={() => setConfirmAuto((atual) => (atual ? { ...atual, passo: 2 } : atual))}
                sx={{ minHeight: 44 }}
              >
                Continuar
              </Button>
            ) : (
              <Button
                variant="contained"
                color={confirmAuto.ativo ? "error" : "primary"}
                data-testid="botao-confirmar-auto-publish"
                disabled={enviandoAuto}
                onClick={() => void confirmarAutoPublish()}
                sx={{ minHeight: 44 }}
              >
                {enviandoAuto
                  ? "Aplicando…"
                  : confirmAuto.ativo
                    ? "Sim, liberar auto-publish"
                    : "Bloquear auto-publish"}
              </Button>
            )}
          </DialogActions>
        </Dialog>
      ) : null}
    </Box>
  )
}

export default AprovacaoScreen
