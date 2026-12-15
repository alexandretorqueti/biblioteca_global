/**
 * SolicitacaoScreen — Planejamento › Solicitação (F-UI-3, tarefa
 * mg-fui3-tela-solicitar-web-20261215, subtarefa 2).
 *
 * Tela custom "Nova solicitação": cria o brief via CRUD genérico com status
 * `rascunho` (o `status` NUNCA sai do corpo — transições somente pelo fluxo
 * de aprovação, UC-10) e, no botão Gerar, mostra a estimativa de custo
 * (POST /geracao/estimativa) + situação semanal (GET /geracao/orcamento)
 * ANTES de qualquer enfileiramento. Confirmado o modal, a cadeia auditada é:
 *
 *   POST /fluxo/brief/status { briefId, para: "aprovado_geracao" }
 *     → POST /geracao/solicitar { briefId, prompt?, confirmarEstouro? }
 *
 * Guard-rail UC-09: `bloqueio` do estimativa (ou `estouroPrevisto` do
 * orçamento) exige confirmação explícita — o corpo só leva `confirmarEstouro`
 * quando o checkbox está marcado (booleano estrito). Bloqueio ABSOLUTO
 * (esgotado, `details.absoluto`) não tem override no front.
 *
 * Acompanhamento na própria tela: GET /geracao/status?briefId= (jobs com
 * tipo/status/rev/attempt/custo estimado-real, peças com rev/status/
 * artefinalUrl/thumbnailUrl e custo consolidado), com refresh manual e
 * automático após solicitar. Erros do back (formato não gerável, canal
 * ausente, bloqueios guard-rail, validações do CRUD) são exibidos com
 * data-testid estáveis, sem quebrar a tela.
 *
 * Padrões das telas irmas (BriefsScreen/ProducaoScreen/DashboardScreen):
 * `bundle.http.request` com auth access, `moedaBRL` para centavos,
 * STATUS_LABELS, paginação do CRUD genérico. Campos obrigatórios do cliente
 * espelham a declaração `briefs_cadastro` de config.ts (required da spec):
 * titulo/objetivo/formato exigidos; tema/prompt, canal e campanha opcionais
 * (critério de aceite da subtarefa).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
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
  Divider,
  FormControlLabel,
  LinearProgress,
  MenuItem,
  Paper,
  Select,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from "@mui/material"
import AutoAwesomeRoundedIcon from "@mui/icons-material/AutoAwesomeRounded"
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded"
import SaveRoundedIcon from "@mui/icons-material/SaveRounded"
import type { CustomScreenComponent } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-solicitacao"

/** Fallback de prefixo CRUD (o slug real vem da sessão autenticada). */
const SLUG = "marketingglobal"

const PAGINA_TAM = 100
const PAGINAS_MAX = 10

/** Perfis com escrita no CRUD genérico (mesma lista das telas do macro). */
const PERFIS_ESCRITA = ["admin", "gerente", "operador"]

// ---------------------------------------------------------------------------
// Tipos (contratos vigentes da API — fontes: geracao.controller/service.ts,
// fluxo.controller.ts e schema.ts/briefs)
// ---------------------------------------------------------------------------

interface NomeRow {
  id: number
  nome: string
}

interface Paginacao<T> {
  items?: T[]
  total?: number
}

/** Resposta de `GET /geracao/orcamento` (SituacaoOrcamento do back, UC-09). */
interface SituacaoOrcamento {
  semanaIso: string
  limiteCentavos: number | null
  gastoCentavos: number
  previstoCentavos: number
  percentual: number | null
  alerta80: boolean
  estouroPrevisto: boolean
  esgotado: boolean
  semLimite: boolean
  origemLimite?: string
}

/** Linha simulada da cadeia que seria enfileirada (JobEstimativa do back). */
interface JobEstimativa {
  tipo: string
  provider: string | null
  modelo: string | null
  custoEstimadoCentavos: number
}

/** Bloqueio UC-09 do estimativa (BloqueioEstimativa do back). */
interface BloqueioEstimativa {
  message: string
  codigo: string
  details: {
    codigo: string
    motivo: string
    briefId: number
    rev: number
    semanaIso: string
    gastoCentavos: number
    limiteCentavos: number | null
    previstoCentavos: number
    percentual: number | null
    /** true = esgotado (≥100%): bloqueio absoluto, sem confirmação. */
    absoluto: boolean
  }
}

/** Resposta de `POST /geracao/estimativa` (ResultadoEstimativaGeracao). */
interface ResultadoEstimativa {
  custoEstimadoCentavos: number
  jobs: JobEstimativa[]
  situacaoOrcamento: SituacaoOrcamento
  bloqueio: BloqueioEstimativa | null
}

/** Resposta de `POST /geracao/solicitar` (ResultadoSolicitacaoGeracao). */
interface ResultadoSolicitacao {
  pecaId: number
  jobIds: number[]
  rev: number
  formato: string
  custoEstimadoCentavos: number
  utm?: { source?: string; campaign?: string; content?: string; shortlink?: string | null }
}

/** Resposta de `GET /geracao/status?briefId=` (StatusConsolidado do back). */
interface StatusConsolidado {
  brief: { id: number; titulo: string; formato: string | null; status: string | null } | null
  pecas: Array<{
    id: number
    rev: number
    formato: string
    status: string
    artefinalUrl: string | null
    thumbnailUrl: string | null
    duracaoSegundos: number | null
  }>
  jobs: Array<{
    id: number
    tipo: string | null
    status: string
    rev: number | null
    attempt: number
    custoEstimadoCentavos: number | null
    custoRealCentavos: number | null
  }>
  custo: { estimadoCentavos: number; realCentavos: number; acumuladoCentavos: number }
}

/** Labels dos enums (espelho FORMATOS/OBJETIVOS de config.ts — valores
 * exatos; rótulo só humanizado). */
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

/** STATUS_LABELS — espelho dos enums de briefs/jobs/pecas (schema.ts). */
const STATUS_LABELS: Record<string, string> = {
  rascunho: "Rascunho",
  aprovado_geracao: "Aprovado (geração)",
  em_producao: "Em produção",
  concluido: "Concluído",
  cancelado: "Cancelado",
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
}

function rotuloStatus(status: string | null | undefined): string {
  if (!status) return "—"
  return STATUS_LABELS[status] ?? status
}

// ---------------------------------------------------------------------------
// Utilidades (mesmas convenções das telas irmas)
// ---------------------------------------------------------------------------

function ehObjeto(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor)
}

/** Mensagem legível de erro da API (details do CRUD/guard-rails/fluxo). */
function textoDoErro(erro: unknown): string {
  if (erro && typeof erro === "object") {
    const bruto = erro as { message?: unknown; details?: unknown; status?: unknown }
    const d = bruto.details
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
    if (ehObjeto(d)) {
      const motivo = d.motivo
      if (typeof motivo === "string" && motivo.trim().length > 0) return motivo.trim()
      const codigo = d.codigo
      if (typeof codigo === "string" && codigo.trim().length > 0) return codigo.trim()
    }
    if (typeof bruto.message === "string" && bruto.message.trim().length > 0) {
      return bruto.message.trim()
    }
    const status = bruto.status
    if (typeof status === "number") return `A API respondeu ${String(status)}.`
  }
  return "Erro inesperado ao falar com a API."
}

/** Data local de hoje como yyyy-mm-dd (comparável com o input type=date). */
function hojeISO(): string {
  const agora = new Date()
  const mes = String(agora.getMonth() + 1).padStart(2, "0")
  const dia = String(agora.getDate()).padStart(2, "0")
  return `${String(agora.getFullYear())}-${mes}-${dia}`
}

const FORMATO_MOEDA = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" })

/** Centavos → "R$ X,XX"; `null` quando não registrado (honesto: não inventa). */
function moedaBRL(centavos: number | null | undefined): string | null {
  if (typeof centavos !== "number" || !Number.isFinite(centavos)) return null
  return FORMATO_MOEDA.format(centavos / 100)
}

// ---------------------------------------------------------------------------
// Formulário "Nova solicitação"
// ---------------------------------------------------------------------------

interface FormSolicitacao {
  titulo: string
  /** "" = sem tema (prompt livre fica no campo tema/prompt). */
  tema: string
  objetivo: string
  formato: string
  /** "" = nenhuma. */
  campanhaId: string
  canalId: string
  agenteId: string
  /** "" = sem prazo; yyyy-mm-dd. */
  prazo: string
  /** Tema/prompt opcional enviado como `prompt` em solicitar/estimativa. */
  prompt: string
}

function formVazio(): FormSolicitacao {
  return {
    titulo: "",
    tema: "",
    objetivo: "",
    formato: "",
    campanhaId: "",
    canalId: "",
    agenteId: "",
    prazo: "",
    prompt: "",
  }
}

interface Feedback {
  tipo: "ok" | "erro"
  titulo: string
}

/** Estado do modal de confirmação do disparo. */
interface ModalGerarState {
  /** Brief recém-criado (ou selecionado) que será solicitado. */
  briefId: number
  briefTitulo: string
  formato: string
  canalId: number | null
  tema: string
  objetivo: string | null
  prompt: string
  /** Estimativa já carregada (null enquanto POST /geracao/estimativa roda). */
  estimativa: ResultadoEstimativa | null
  /** Erro do POST /geracao/estimativa (ex.: formato não gerável). */
  erroEstimativa: string | null
  /** Erro do POST /geracao/solicitar (recusa guard-rail ou de domínio). */
  erroSolicitar: { mensagem: string; codigo: string | null; absoluto: boolean } | null
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

const SolicitacaoScreen: CustomScreenComponent = function SolicitacaoScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`
  const podeEscrever = PERFIS_ESCRITA.includes(auth?.projeto?.perfil ?? "")

  const [canais, setCanais] = useState<NomeRow[]>([])
  const [campanhas, setCampanhas] = useState<NomeRow[]>([])
  const [agentes, setAgentes] = useState<NomeRow[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [form, setForm] = useState<FormSolicitacao>(formVazio)
  const [erroForm, setErroForm] = useState<string | null>(null)
  const [salvando, setSalvando] = useState(false)
  /** Brief recém-criado (rascunho) — alvo dos botões Gerar/Acompanhar. */
  const [rascunhoCriado, setRascunhoCriado] = useState<{ id: number; titulo: string } | null>(null)
  const [modalGerar, setModalGerar] = useState<ModalGerarState | null>(null)
  const [confirmarEstouro, setConfirmarEstouro] = useState(false)
  const [ocupadoGerar, setOcupadoGerar] = useState(false)

  // ---- Acompanhamento (GET /geracao/status?briefId=) ----------------------

  const [acompanhandoId, setAcompanhandoId] = useState<number | null>(null)
  const [consolidado, setConsolidado] = useState<StatusConsolidado | null>(null)
  const [carregandoStatus, setCarregandoStatus] = useState(false)
  const [erroStatus, setErroStatus] = useState<string | null>(null)
  const statusRef = useRef(0)

  const carregarStatus = useCallback(
    async (briefId: number) => {
      if (!bundle) return
      const geracao = ++statusRef.current
      setCarregandoStatus(true)
      setErroStatus(null)
      try {
        const resposta = await bundle.http.request<StatusConsolidado>("GET", "/geracao/status", {
          query: { briefId },
          auth: "access",
        })
        if (geracao === statusRef.current) setConsolidado(resposta ?? null)
      } catch (erro) {
        if (geracao === statusRef.current) setErroStatus(textoDoErro(erro))
      } finally {
        if (geracao === statusRef.current) setCarregandoStatus(false)
      }
    },
    [bundle],
  )

  // ---- Carga (CRUD genérico do escopo) -------------------------------------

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
      setErroCarga("Sessão indisponível — faça login para solicitar peças.")
      return
    }
    setCarregando(true)
    setErroCarga(null)
    try {
      const [c, ca, a] = await Promise.all([
        pegarPaginas<NomeRow>("canais"),
        pegarPaginas<NomeRow>("campanhas"),
        pegarPaginas<NomeRow>("agentes_config"),
      ])
      setCanais(c)
      setCampanhas(ca)
      setAgentes(a)
    } catch (erro) {
      setErroCarga(textoDoErro(erro))
    } finally {
      setCarregando(false)
    }
  }, [bundle, pegarPaginas])

  useEffect(() => {
    void carregar()
  }, [carregar])

  // ---- Validação do formulário (espelha o required de briefs_cadastro) ----

  /**
   * Validação do cliente. CRITÉRIO DE ACEITE da subtarefa: titulo, objetivo e
   * formato são exigidos; tema/prompt, canal e campanha são OPCIONAIS. O
   * `tema` é obrigatório na declaração de referência (`briefs_cadastro`), mas
   * o CRUD genérico aceita `tema` nulo na ausência de default — quando vazio,
   * o corpo omite a chave (mesma estratégia dos opcionais numéricos).
   */
  const validarForm = useCallback((): string | null => {
    if (form.titulo.trim().length === 0) return "Título é obrigatório."
    if (form.objetivo === "") return "Objetivo é obrigatório."
    if (form.formato === "") return "Formato é obrigatório."
    if (form.prazo !== "" && form.prazo < hojeISO()) {
      return "Prazo deve ser hoje ou depois (data mínima: hoje)."
    }
    return null
  }, [form])

  /** Monta o corpo do POST de brief — `status` NUNCA entra (UC-10). */
  const corpoBrief = useCallback((): Record<string, unknown> => {
    const corpo: Record<string, unknown> = {
      titulo: form.titulo.trim(),
      objetivo: form.objetivo,
      formato: form.formato,
    }
    const tema = form.tema.trim()
    if (tema.length > 0) corpo.tema = tema
    const opcionais: Array<[string, string]> = [
      ["campanhaId", form.campanhaId],
      ["canalId", form.canalId],
      ["agenteId", form.agenteId],
    ]
    for (const [chave, valor] of opcionais) {
      if (valor !== "") corpo[chave] = Number(valor)
    }
    if (form.prazo !== "") corpo.prazo = form.prazo
    return corpo
  }, [form])

  // ---- Salvar rascunho (POST no CRUD de briefs) ---------------------------

  const salvarRascunho = useCallback(async (): Promise<number | null> => {
    if (!bundle || salvando) return null
    const erro = validarForm()
    if (erro !== null) {
      setErroForm(erro)
      return null
    }
    setErroForm(null)
    setFeedback(null)
    setSalvando(true)
    try {
      const criado = await bundle.http.request<{ id?: number }>("POST", `${prefixo}/briefs`, {
        body: corpoBrief(),
        auth: "access",
      })
      const id = typeof criado?.id === "number" ? criado.id : null
      setRascunhoCriado({ id: id ?? 0, titulo: form.titulo.trim() })
      setFeedback({
        tipo: "ok",
        titulo:
          id === null
            ? `Brief "${form.titulo.trim()}" salvo como rascunho — sem id na resposta; use "Acompanhar" informando o id do brief.`
            : `Brief "${form.titulo.trim()}" salvo como rascunho — confirme o custo no botão Gerar para enfileirar.`,
      })
      return id
    } catch (erro_) {
      setErroForm(`Não foi possível salvar: ${textoDoErro(erro_)}`)
      return null
    } finally {
      setSalvando(false)
    }
  }, [bundle, corpoBrief, form.prazo, form.titulo, prefixo, salvando, validarForm])

  // ---- Gerar: estimativa → modal de confirmação ---------------------------

  /**
   * Abre o modal: POST /geracao/estimativa (dry-run — SEM enfileirar nada e
   * SEM alterar o status do brief). O custo por etapa e a situação semanal
   * vêm prontos do back; nada é recalculado no cliente.
   */
  const abrirGerar = useCallback(
    async (briefId: number) => {
      if (!bundle || ocupadoGerar) return
      setFeedback(null)
      setConfirmarEstouro(false)
      const estado: ModalGerarState = {
        briefId,
        briefTitulo: rascunhoCriado?.titulo ?? `Brief #${String(briefId)}`,
        formato: form.formato,
        canalId: form.canalId === "" ? null : Number(form.canalId),
        tema: form.tema.trim(),
        objetivo: form.objetivo === "" ? null : form.objetivo,
        prompt: form.prompt.trim(),
        estimativa: null,
        erroEstimativa: null,
        erroSolicitar: null,
      }
      setModalGerar(estado)
      try {
        const estimativa = await bundle.http.request<ResultadoEstimativa>(
          "POST",
          "/geracao/estimativa",
          {
            body: {
              briefId,
              ...(estado.prompt.length > 0 ? { prompt: estado.prompt } : {}),
              ...(estado.formato !== "" ? { formato: estado.formato } : {}),
              ...(estado.canalId !== null ? { canalId: estado.canalId } : {}),
              ...(estado.tema.length > 0 ? { tema: estado.tema } : {}),
              ...(estado.objetivo !== null ? { objetivo: estado.objetivo } : {}),
            },
            auth: "access",
          },
        )
        setModalGerar((m) => (m && m.briefId === briefId ? { ...m, estimativa: estimativa ?? null } : m))
      } catch (erro) {
        setModalGerar((m) =>
          m && m.briefId === briefId ? { ...m, erroEstimativa: textoDoErro(erro) } : m,
        )
      }
    },
    [bundle, form.canalId, form.formato, form.objetivo, form.prompt, form.tema, ocupadoGerar, rascunhoCriado],
  )

  /** UC-09: estouro exige confirmação explícita; esgotado é bloqueio absoluto. */
  const bloqueioAtivo = useMemo(() => {
    const b = modalGerar?.estimativa?.bloqueio ?? null
    if (b !== null) return b
    const sit = modalGerar?.estimativa?.situacaoOrcamento ?? null
    if (sit !== null && sit.estouroPrevisto) {
      return {
        message: "Situação da semana estoura o limite previsto (UC-09).",
        codigo: sit.esgotado ? "orcamento_esgotado" : "orcamento_estouro",
        details: {
          codigo: sit.esgotado ? "orcamento_esgotado" : "orcamento_estouro",
          motivo: sit.esgotado ? "orcamento_esgotado" : "orcamento_estouro",
          briefId: modalGerar?.briefId ?? 0,
          rev: 1,
          semanaIso: sit.semanaIso,
          gastoCentavos: sit.gastoCentavos,
          limiteCentavos: sit.limiteCentavos,
          previstoCentavos: sit.previstoCentavos,
          percentual: sit.percentual,
          absoluto: sit.esgotado === true,
        },
      } satisfies BloqueioEstimativa
    }
    return null
  }, [modalGerar])

  const bloqueioAbsoluto = bloqueioAtivo?.details.absoluto === true
  const exigeConfirmacao = bloqueioAtivo !== null && !bloqueioAbsoluto

  /**
   * Confirmação do disparo. O brief está em `rascunho` (criado acima) —
   * UC-10: NUNCA se solicita um brief em rascunho; a cadeia é
   * POST /fluxo/brief/status (rascunho → aprovado_geracao) e SÓ ENTÃO
   * POST /geracao/solicitar. `confirmarEstouro` só sai no corpo quando a
   * confirmação explícita está marcada (booleano estrito).
   */
  const confirmarGerar = useCallback(async () => {
    if (!bundle || !modalGerar || ocupadoGerar) return
    if (bloqueioAbsoluto) return
    if (exigeConfirmacao && !confirmarEstouro) return
    const { briefId, prompt } = modalGerar
    setOcupadoGerar(true)
    setModalGerar((m) => (m ? { ...m, erroSolicitar: null } : m))
    try {
      await bundle.http.request<unknown>("POST", "/fluxo/brief/status", {
        body: { briefId, para: "aprovado_geracao" },
        auth: "access",
      })
      const resultado = await bundle.http.request<ResultadoSolicitacao>(
        "POST",
        "/geracao/solicitar",
        {
          body: {
            briefId,
            ...(prompt.length > 0 ? { prompt } : {}),
            ...(exigeConfirmacao && confirmarEstouro ? { confirmarEstouro: true } : {}),
          },
          auth: "access",
        },
      )
      setModalGerar(null)
      setFeedback({
        tipo: "ok",
        titulo:
          `Geração solicitada — brief #${String(briefId)}: peça ${String(resultado?.pecaId ?? "?")} ` +
          `(rev ${String(resultado?.rev ?? "?")}), ${String(resultado?.jobIds?.length ?? 0)} job(s) na fila, ` +
          `custo estimado ${moedaBRL(resultado?.custoEstimadoCentavos) ?? "—"}.`,
      })
      setAcompanhandoId(briefId)
      await carregarStatus(briefId)
    } catch (erro) {
      const d = (erro as { details?: unknown })?.details
      const codigo = ehObjeto(d) && typeof d.codigo === "string" ? d.codigo : null
      const absoluto = codigo === "orcamento_esgotado" || (ehObjeto(d) ? d.absoluto === true : false)
      setModalGerar((m) =>
        m ? { ...m, erroSolicitar: { mensagem: textoDoErro(erro), codigo, absoluto } } : m,
      )
      // O fluxo já pode ter passado (brief aprovado_geracao): o acompanhamento
      // é atualizado para refletir o estado real da cadeia.
      await carregarStatus(briefId)
    } finally {
      setOcupadoGerar(false)
    }
  }, [bloqueioAbsoluto, bundle, carregarStatus, confirmarEstouro, exigeConfirmacao, modalGerar, ocupadoGerar])

  const podeConfirmarGerar = useMemo(
    () =>
      modalGerar !== null &&
      modalGerar.estimativa !== null &&
      modalGerar.erroEstimativa === null &&
      !ocupadoGerar &&
      !bloqueioAbsoluto &&
      (!exigeConfirmacao || confirmarEstouro),
    [bloqueioAbsoluto, confirmarEstouro, exigeConfirmacao, modalGerar, ocupadoGerar],
  )

  // ---- Render ----------------------------------------------------------------

  const alterar = (campo: keyof FormSolicitacao) => (
    evento: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => {
    const valor = evento.target.value
    setForm((f) => ({ ...f, [campo]: valor }))
  }

  return (
    <Box sx={{ p: 0.5, maxWidth: 1100, mx: "auto" }} data-testid="solicitacao-screen">
      <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1} sx={{ mb: 1, flexWrap: "wrap", gap: 1 }}>
        <Typography variant="h6" sx={{ fontWeight: 800 }}>
          Solicitação de peça
        </Typography>
        <Button
          size="small"
          startIcon={<RefreshRoundedIcon />}
          onClick={() => {
            void carregar()
            if (acompanhandoId !== null) void carregarStatus(acompanhandoId)
          }}
          disabled={carregando}
          data-testid="botao-atualizar"
          sx={{ minHeight: 44, minWidth: 44 }}
        >
          Atualizar
        </Button>
      </Stack>

      {carregando ? (
        <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }}>
          <CircularProgress size={18} data-testid="loading-spinner" />
          <Typography variant="body2" color="text.secondary">
            Carregando canais, campanhas e agentes…
          </Typography>
        </Stack>
      ) : null}
      {erroCarga !== null ? (
        <Alert severity="error" sx={{ mb: 1 }} data-testid="erro-carga">
          {`Não foi possível carregar os catálogos: ${erroCarga}`}
        </Alert>
      ) : null}

      {/* ---- Nova solicitação (formulário) ---- */}
      <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
        <Typography variant="subtitle1" sx={{ fontWeight: 800, mb: 1 }}>
          Nova solicitação
        </Typography>
        <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 1.5 }} data-testid="legenda-form">
          O brief é criado como rascunho (status não sai do formulário — transições só pelo fluxo de
          aprovação, UC-10). Gerar mostra a estimativa de custo antes de enfileirar.
        </Typography>
        {erroForm !== null ? (
          <Alert severity="error" sx={{ mb: 1.5 }} data-testid="erro-form">
            {erroForm}
          </Alert>
        ) : null}
        {feedback !== null ? (
          <Alert severity={feedback.tipo === "ok" ? "success" : "error"} sx={{ mb: 1.5 }} data-testid={`feedback-${feedback.tipo}`}>
            {feedback.titulo}
          </Alert>
        ) : null}

        <Stack spacing={2}>
          <TextField
            label="Título"
            required
            fullWidth
            value={form.titulo}
            onChange={alterar("titulo")}
            slotProps={{ htmlInput: { "data-testid": "input-titulo" } }}
          />
          <TextField
            label="Tema"
            fullWidth
            value={form.tema}
            onChange={alterar("tema")}
            helperText="Opcional — usado pelo template do prompt quando preenchido"
            slotProps={{ htmlInput: { "data-testid": "input-tema" } }}
          />
          <TextField
            label="Tema/prompt (instrução para a geração)"
            fullWidth
            multiline
            minRows={2}
            value={form.prompt}
            onChange={alterar("prompt")}
            helperText="Opcional — enviado como prompt em POST /geracao/solicitar"
            slotProps={{ htmlInput: { "data-testid": "input-prompt" } }}
          />
          <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
            <Select
              displayEmpty
              fullWidth
              value={form.objetivo}
              onChange={(e) => setForm((f) => ({ ...f, objetivo: e.target.value }))}
              data-testid="select-objetivo"
              renderValue={(v) => (v === "" ? "Objetivo *" : (OBJETIVO_LABELS[String(v)] ?? String(v)))}
            >
              <MenuItem value="" disabled>
                Objetivo *
              </MenuItem>
              {Object.entries(OBJETIVO_LABELS).map(([valor, rotulo]) => (
                <MenuItem key={valor} value={valor} data-testid={`objetivo-${valor}`}>
                  {rotulo}
                </MenuItem>
              ))}
            </Select>
            <Select
              displayEmpty
              fullWidth
              value={form.formato}
              onChange={(e) => setForm((f) => ({ ...f, formato: e.target.value }))}
              data-testid="select-formato"
              renderValue={(v) => (v === "" ? "Formato *" : (FORMATO_LABELS[String(v)] ?? String(v)))}
            >
              <MenuItem value="" disabled>
                Formato *
              </MenuItem>
              {Object.entries(FORMATO_LABELS).map(([valor, rotulo]) => (
                <MenuItem key={valor} value={valor} data-testid={`formato-${valor}`}>
                  {rotulo}
                </MenuItem>
              ))}
            </Select>
          </Stack>
          <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
            <Select
              displayEmpty
              fullWidth
              value={form.canalId}
              onChange={(e) => setForm((f) => ({ ...f, canalId: e.target.value }))}
              data-testid="select-canal"
              renderValue={(v) =>
                v === "" ? "Canal (opcional)" : (canais.find((c) => Number(c.id) === Number(v))?.nome ?? String(v))
              }
            >
              <MenuItem value="">Canal (opcional)</MenuItem>
              {canais.map((c) => (
                <MenuItem key={String(c.id)} value={String(c.id)} data-testid={`canal-${String(c.id)}`}>
                  {c.nome}
                </MenuItem>
              ))}
            </Select>
            <Select
              displayEmpty
              fullWidth
              value={form.campanhaId}
              onChange={(e) => setForm((f) => ({ ...f, campanhaId: e.target.value }))}
              data-testid="select-campanha"
              renderValue={(v) =>
                v === "" ? "Campanha (opcional)" : (campanhas.find((c) => Number(c.id) === Number(v))?.nome ?? String(v))
              }
            >
              <MenuItem value="">Campanha (opcional)</MenuItem>
              {campanhas.map((c) => (
                <MenuItem key={String(c.id)} value={String(c.id)} data-testid={`campanha-${String(c.id)}`}>
                  {c.nome}
                </MenuItem>
              ))}
            </Select>
          </Stack>
          <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
            <Select
              displayEmpty
              fullWidth
              value={form.agenteId}
              onChange={(e) => setForm((f) => ({ ...f, agenteId: e.target.value }))}
              data-testid="select-agente"
              renderValue={(v) =>
                v === "" ? "Agente (opcional)" : (agentes.find((a) => Number(a.id) === Number(v))?.nome ?? String(v))
              }
            >
              <MenuItem value="">Agente (opcional)</MenuItem>
              {agentes.map((a) => (
                <MenuItem key={String(a.id)} value={String(a.id)} data-testid={`agente-${String(a.id)}`}>
                  {a.nome}
                </MenuItem>
              ))}
            </Select>
            <TextField
              label="Prazo"
              type="date"
              fullWidth
              value={form.prazo}
              onChange={alterar("prazo")}
              helperText="Opcional — data mínima: hoje"
              slotProps={{ inputLabel: { shrink: true }, htmlInput: { "data-testid": "input-prazo", min: hojeISO() } }}
            />
          </Stack>

          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
            <Button
              variant="outlined"
              startIcon={<SaveRoundedIcon />}
              onClick={() => {
                void salvarRascunho()
              }}
              disabled={!podeEscrever || salvando || carregando}
              data-testid="botao-salvar-rascunho"
              sx={{ minHeight: 44 }}
            >
              {salvando ? "Salvando…" : "Salvar rascunho"}
            </Button>
            <Button
              variant="contained"
              startIcon={<AutoAwesomeRoundedIcon />}
              onClick={() => {
                void (async () => {
                  const id = rascunhoCriado?.id ?? (await salvarRascunho())
                  if (id !== null && id > 0) await abrirGerar(id)
                })()
              }}
              disabled={!podeEscrever || salvando || carregando || ocupadoGerar}
              data-testid="botao-gerar"
              sx={{ minHeight: 44 }}
            >
              {ocupadoGerar ? "Processando…" : "Gerar"}
            </Button>
            <Button
              variant="text"
              onClick={() => {
                setFeedback(null)
                setErroForm(null)
                setForm(formVazio())
                setRascunhoCriado(null)
                setModalGerar(null)
              }}
              disabled={salvando || ocupadoGerar}
              data-testid="botao-limpar"
              sx={{ minHeight: 44 }}
            >
              Limpar
            </Button>
          </Stack>
        </Stack>
      </Paper>

      {/* ---- Acompanhamento ---- */}
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1} sx={{ mb: 1 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 800 }}>
            Acompanhamento
          </Typography>
          <Stack direction="row" spacing={1} alignItems="center">
            <TextField
              label="Brief"
              type="number"
              size="small"
              value={acompanhandoId === null ? "" : String(acompanhandoId)}
              onChange={(e) => {
                const n = Number(e.target.value)
                setAcompanhandoId(Number.isFinite(n) && n > 0 ? n : null)
                setConsolidado(null)
                setErroStatus(null)
              }}
              slotProps={{ htmlInput: { "data-testid": "input-acompanhar-id", min: 1 } }}
              sx={{ width: 140 }}
            />
            <Button
              size="small"
              onClick={() => {
                if (acompanhandoId !== null) void carregarStatus(acompanhandoId)
              }}
              disabled={acompanhandoId === null || carregandoStatus}
              data-testid="botao-acompanhar"
              sx={{ minHeight: 44 }}
            >
              {carregandoStatus ? "Consultando…" : "Consultar"}
            </Button>
          </Stack>
        </Stack>

        {erroStatus !== null ? (
          <Alert severity="error" sx={{ mb: 1 }} data-testid="erro-status">
            {`Falha ao consultar GET /geracao/status: ${erroStatus}`}
          </Alert>
        ) : null}

        {consolidado === null && !carregandoStatus && erroStatus === null ? (
          <Typography variant="body2" color="text.secondary" data-testid="vazio-status">
            {acompanhandoId === null
              ? "Informe um brief (ou salve um rascunho) e consulte para acompanhar jobs, peças e custo."
              : "Sem dados para este brief — confirme a consulta."}
          </Typography>
        ) : null}

        {consolidado !== null ? (
          <Stack spacing={1.5} data-testid="painel-acompanhamento">
            {consolidado.brief !== null ? (
              <Typography variant="body2" data-testid="status-brief">
                {`Brief #${String(consolidado.brief.id)} — "${consolidado.brief.titulo}" · ${
                  consolidado.brief.formato ? (FORMATO_LABELS[consolidado.brief.formato] ?? consolidado.brief.formato) : "—"
                } · status: ${rotuloStatus(consolidado.brief.status)}`}
              </Typography>
            ) : null}

            <Box>
              <Typography variant="subtitle2" sx={{ fontWeight: 800 }}>
                Jobs
              </Typography>
              {consolidado.jobs.length === 0 ? (
                <Typography variant="body2" color="text.secondary" data-testid="vazio-jobs">
                  Nenhum job enfileirado para este brief.
                </Typography>
              ) : (
                <Table size="small" data-testid="tabela-jobs">
                  <TableHead>
                    <TableRow>
                      <TableCell>#</TableCell>
                      <TableCell>Tipo</TableCell>
                      <TableCell>Status</TableCell>
                      <TableCell>Rev</TableCell>
                      <TableCell>Tentativa</TableCell>
                      <TableCell align="right">Custo estimado</TableCell>
                      <TableCell align="right">Custo real</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {consolidado.jobs.map((job) => (
                      <TableRow key={String(job.id)} data-testid={`job-${String(job.id)}`}>
                        <TableCell>{String(job.id)}</TableCell>
                        <TableCell>{job.tipo ?? "—"}</TableCell>
                        <TableCell>
                          <Chip size="small" label={rotuloStatus(job.status)} data-testid={`job-status-${String(job.id)}`} />
                        </TableCell>
                        <TableCell>{job.rev === null ? "—" : String(job.rev)}</TableCell>
                        <TableCell>{String(job.attempt)}</TableCell>
                        <TableCell align="right">{moedaBRL(job.custoEstimadoCentavos) ?? "—"}</TableCell>
                        <TableCell align="right">{moedaBRL(job.custoRealCentavos) ?? "—"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </Box>

            <Box>
              <Typography variant="subtitle2" sx={{ fontWeight: 800 }}>
                Peças
              </Typography>
              {consolidado.pecas.length === 0 ? (
                <Typography variant="body2" color="text.secondary" data-testid="vazio-pecas">
                  Nenhuma peça gerada ainda.
                </Typography>
              ) : (
                <Table size="small" data-testid="tabela-pecas">
                  <TableHead>
                    <TableRow>
                      <TableCell>#</TableCell>
                      <TableCell>Formato</TableCell>
                      <TableCell>Rev</TableCell>
                      <TableCell>Status</TableCell>
                      <TableCell>Artefato</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {consolidado.pecas.map((peca) => (
                      <TableRow key={String(peca.id)} data-testid={`peca-${String(peca.id)}`}>
                        <TableCell>{String(peca.id)}</TableCell>
                        <TableCell>{FORMATO_LABELS[peca.formato] ?? peca.formato}</TableCell>
                        <TableCell data-testid={`peca-rev-${String(peca.id)}`}>{String(peca.rev)}</TableCell>
                        <TableCell>
                          <Chip size="small" label={rotuloStatus(peca.status)} data-testid={`peca-status-${String(peca.id)}`} />
                        </TableCell>
                        <TableCell>
                          {peca.artefinalUrl !== null ? (
                            <Typography
                              variant="caption"
                              component="a"
                              href={peca.artefinalUrl}
                              target="_blank"
                              rel="noreferrer"
                              data-testid={`peca-artefinal-${String(peca.id)}`}
                            >
                              arte final
                            </Typography>
                          ) : peca.thumbnailUrl !== null ? (
                            <Typography
                              variant="caption"
                              component="a"
                              href={peca.thumbnailUrl}
                              target="_blank"
                              rel="noreferrer"
                              data-testid={`peca-thumbnail-${String(peca.id)}`}
                            >
                              thumbnail
                            </Typography>
                          ) : (
                            "—"
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </Box>

            <Stack direction="row" spacing={2} flexWrap="wrap" useFlexGap data-testid="custo-consolidado">
              <Typography variant="body2">
                {`Custo estimado: ${moedaBRL(consolidado.custo?.estimadoCentavos) ?? "—"}`}
              </Typography>
              <Typography variant="body2">
                {`Custo real: ${moedaBRL(consolidado.custo?.realCentavos) ?? "—"}`}
              </Typography>
              <Typography variant="body2" sx={{ fontWeight: 700 }}>
                {`Acumulado: ${moedaBRL(consolidado.custo?.acumuladoCentavos) ?? "—"}`}
              </Typography>
            </Stack>
          </Stack>
        ) : null}
      </Paper>

      {/* ---- Modal: estimativa + confirmação (UC-09) ---- */}
      <Dialog
        open={modalGerar !== null}
        onClose={() => {
          if (!ocupadoGerar) setModalGerar(null)
        }}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>Gerar peça — confirmar</DialogTitle>
        <DialogContent dividers>
          {modalGerar && (
            <Stack spacing={1.5} data-testid="dialog-confirmar-gerar">
              <Typography variant="body2" data-testid="gerar-alvo">
                {`Brief #${String(modalGerar.briefId)} — "${modalGerar.briefTitulo}"`}
                {modalGerar.formato !== ""
                  ? ` · ${FORMATO_LABELS[modalGerar.formato] ?? modalGerar.formato}`
                  : ""}
              </Typography>
              <Typography variant="caption" color="text.secondary" data-testid="gerar-cadeia">
                Cadeia: POST /fluxo/brief/status (rascunho → aprovado_geracao) → POST /geracao/solicitar.
              </Typography>

              {modalGerar.erroEstimativa !== null ? (
                <Alert severity="error" data-testid="erro-estimativa">
                  {`A estimativa falhou: ${modalGerar.erroEstimativa}`}
                </Alert>
              ) : !modalGerar.estimativa ? (
                <Stack direction="row" spacing={1} alignItems="center">
                  <CircularProgress size={18} data-testid="loading-estimativa" />
                  <Typography variant="body2" color="text.secondary">
                    Consultando POST /geracao/estimativa…
                  </Typography>
                </Stack>
              ) : (
                <>
                  <Box>
                    <Typography variant="subtitle2" sx={{ fontWeight: 800 }}>
                      Custo estimado por etapa
                    </Typography>
                    <Stack spacing={0.5} sx={{ mt: 0.5 }}>
                      {modalGerar.estimativa.jobs.map((job, indice) => (
                        <Stack
                          key={`${String(job.tipo)}-${String(indice)}`}
                          direction="row"
                          justifyContent="space-between"
                          spacing={1}
                          data-testid={`estimativa-job-${String(indice)}`}
                        >
                          <Typography variant="body2" noWrap sx={{ minWidth: 0 }}>
                            {`${job.tipo}: ${job.modelo ?? "—"}`}
                          </Typography>
                          <Typography variant="body2" sx={{ whiteSpace: "nowrap" }}>
                            {moedaBRL(job.custoEstimadoCentavos) ?? "—"}
                          </Typography>
                        </Stack>
                      ))}
                      <Divider />
                      <Stack direction="row" justifyContent="space-between" data-testid="estimativa-total">
                        <Typography variant="body2" sx={{ fontWeight: 700 }}>
                          Total estimado
                        </Typography>
                        <Typography variant="body2" sx={{ fontWeight: 700 }}>
                          {moedaBRL(modalGerar.estimativa.custoEstimadoCentavos) ?? "—"}
                        </Typography>
                      </Stack>
                    </Stack>
                  </Box>

                  <Box>
                    <Typography variant="subtitle2" sx={{ fontWeight: 800 }}>
                      Situação da semana (UC-09)
                    </Typography>
                    <Stack spacing={0.75} sx={{ mt: 0.5 }} data-testid="resumo-orcamento">
                      <Typography variant="body2" data-testid="orcamento-semana">
                        {`Semana ${modalGerar.estimativa.situacaoOrcamento.semanaIso}: gasto `}
                        {moedaBRL(modalGerar.estimativa.situacaoOrcamento.gastoCentavos) ?? "—"}
                        {` de ${
                          modalGerar.estimativa.situacaoOrcamento.semLimite ||
                          modalGerar.estimativa.situacaoOrcamento.limiteCentavos == null
                            ? "sem limite definido"
                            : (moedaBRL(modalGerar.estimativa.situacaoOrcamento.limiteCentavos) ?? "—")
                        }`}
                        {modalGerar.estimativa.situacaoOrcamento.percentual != null
                          ? ` — ${String(modalGerar.estimativa.situacaoOrcamento.percentual)}% do limite`
                          : ""}
                        {` · projetado ${moedaBRL(modalGerar.estimativa.situacaoOrcamento.previstoCentavos) ?? "—"}`}
                      </Typography>
                      {modalGerar.estimativa.situacaoOrcamento.percentual != null ? (
                        <LinearProgress
                          variant="determinate"
                          value={Math.min(100, modalGerar.estimativa.situacaoOrcamento.percentual)}
                          color={
                            modalGerar.estimativa.situacaoOrcamento.esgotado
                              ? "error"
                              : modalGerar.estimativa.situacaoOrcamento.alerta80
                                ? "warning"
                                : "primary"
                          }
                          data-testid="barra-orcamento"
                        />
                      ) : null}
                      {modalGerar.estimativa.situacaoOrcamento.alerta80 &&
                      !modalGerar.estimativa.situacaoOrcamento.esgotado ? (
                        <Alert severity="warning" data-testid="alerta-80">
                          Alerta de 80% do orçamento semanal atingido (UC-09).
                        </Alert>
                      ) : null}
                    </Stack>
                  </Box>

                  {bloqueioAtivo !== null ? (
                    <Alert
                      severity={bloqueioAbsoluto ? "error" : "warning"}
                      data-testid={bloqueioAbsoluto ? "bloqueio-esgotado" : "bloqueio-estouro"}
                    >
                      <Typography variant="body2" component="div" data-testid="mensagem-bloqueio">
                        {`Bloqueio UC-09: ${bloqueioAtivo.message}`}
                      </Typography>
                      <Typography variant="caption" component="div" data-testid="codigo-bloqueio">
                        {`Código do backend: ${bloqueioAtivo.codigo}`}
                      </Typography>
                      {bloqueioAbsoluto ? (
                        <Typography variant="caption" component="div">
                          Bloqueio absoluto (orçamento ≥ 100%): `confirmarEstouro` não dribla — não há
                          confirmação possível nesta tela.
                        </Typography>
                      ) : null}
                    </Alert>
                  ) : null}

                  {exigeConfirmacao && !bloqueioAbsoluto ? (
                    <FormControlLabel
                      control={
                        <Checkbox
                          checked={confirmarEstouro}
                          onChange={(evento) => setConfirmarEstouro(evento.target.checked)}
                          data-testid="checkbox-confirmar-estouro"
                          sx={{ py: 0.25, "& .MuiIconButton-root": { p: 0.5 } }}
                        />
                      }
                      label="Autorizo o estouro do orçamento desta semana (UC-09)"
                    />
                  ) : null}
                </>
              )}

              {modalGerar.erroSolicitar !== null ? (
                <Alert
                  severity={modalGerar.erroSolicitar.absoluto ? "error" : "warning"}
                  data-testid="erro-solicitar"
                >
                  <Typography variant="body2" component="div">
                    {`A API recusou o disparo: ${modalGerar.erroSolicitar.mensagem}`}
                  </Typography>
                  {modalGerar.erroSolicitar.codigo !== null ? (
                    <Typography variant="caption" component="div" data-testid="codigo-erro-solicitar">
                      {`Código do backend: ${modalGerar.erroSolicitar.codigo}`}
                    </Typography>
                  ) : null}
                </Alert>
              ) : null}
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => setModalGerar(null)}
            disabled={ocupadoGerar}
            data-testid="botao-cancelar-gerar"
            sx={{ minHeight: 44 }}
          >
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void confirmarGerar()}
            disabled={!podeConfirmarGerar}
            data-testid="botao-confirmar-gerar"
            sx={{ minHeight: 44 }}
          >
            {ocupadoGerar
              ? "Disparando…"
              : exigeConfirmacao && confirmarEstouro
                ? "Gerar com estouro (UC-09)"
                : "Gerar"}
          </Button>
        </DialogActions>
      </Dialog>

      <Divider sx={{ my: 2 }} />
      <Typography variant="caption" color="text.secondary" data-testid="rodape-regras">
        Título, objetivo e formato obrigatórios · Prazo mínimo: hoje · Tema/prompt, canal e campanha
        opcionais · Brief criado como rascunho (status nunca sai do corpo — UC-10) · Estimativa de
        custo e situação UC-09 antes de qualquer enfileiramento · Fluxo aprovado_geracao só via
        POST /fluxo/brief/status · Confirmação de estouro sempre explícita; bloqueio absoluto nunca
      </Typography>
    </Box>
  )
}

export default SolicitacaoScreen
