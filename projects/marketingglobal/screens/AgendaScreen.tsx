/**
 * AgendaScreen — tela `/agenda` do Marketing Global (macro #11, subtarefa 6;
 * UC-04/REQ-F-020/REQ-F-021/REQ-F-025/REQ-I-007).
 *
 * Calendário mês/semana das publicações (CRUD genérico `publicacoes`,
 * SOMENTE LEITURA) com chips por status (agendada | manual_pendente |
 * publicada | falha_publish | cancelada). Ações sempre pelos endpoints do
 * módulo agenda da API:
 * - "Agendar novo": seletor de peça aprovada (filtro client-side por
 *   `status === "aprovada"`; a barreira dura é o servidor — peça não
 *   aprovada → 409 com motivo), canal e data/hora com default
 *   "próxima janela do canal" (espelho client de `janela.ts`; vazio ⇒ o
 *   servidor usa a janela). `POST /agenda/agendar`.
 * - "Reagendar": modal data/hora → `POST /agenda/reagendar` (só publicação
 *   `agendada` é reagendável no servidor).
 * - "Baixar pack": `POST /agenda/manualpack/:publicacaoId` (gera/valida com
 *   regeneração; rev diferente da aprovada → 409 com motivo) e download do
 *   ZIP autenticado via `downloadUrl` retornado (`GET /api/agenda/…/download`).
 * - "Marcar como publicado": modal com campo `urlPublicada` →
 *   `POST /agenda/marcar-publicado` (st4; grava URL e fecha o ciclo).
 * - "Postar tudo aprovado na próxima janela" por canal:
 *   `POST /agenda/proxima-janela` (lote FR-05.2; resultado com
 *   agendadas/ignoradas/falhas visível).
 *
 * Regras da tela (padrão ProducaoScreen):
 * - NENHUM optimistic UI: o calendário só mostra o estado que o servidor
 *   confirmou; 409 → snap-back (nada foi movido localmente) com o `motivo`
 *   visível em alerta; sucesso revalida a lista via refresh.
 * - Item `publicada` é readonly na UI: nenhum botão de ação (registro
 *   canônico imutável; correção = peça derivada).
 * - Sem polling: botão "Atualizar" (refresh manual).
 * - UI: somente `@biblioteca-global/ui` + MUI.
 * - Fora daqui: upload automático YouTube (t13), métricas de shortlink/cliques
 *   (t9), notificação in-app (st3 — server-side).
 */
import { useCallback, useEffect, useMemo, useState } from "react"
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
  IconButton,
  Paper,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from "@mui/material"
import ChevronLeftRoundedIcon from "@mui/icons-material/ChevronLeftRounded"
import ChevronRightRoundedIcon from "@mui/icons-material/ChevronRightRounded"
import DownloadRoundedIcon from "@mui/icons-material/DownloadRounded"
import EventAvailableRoundedIcon from "@mui/icons-material/EventAvailableRounded"
import PostAddRoundedIcon from "@mui/icons-material/PostAddRounded"
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded"
import ScheduleRoundedIcon from "@mui/icons-material/ScheduleRounded"
import UploadRoundedIcon from "@mui/icons-material/UploadRounded"
import type { CustomScreenComponent } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-agenda"

/** Fallback de prefixo CRUD (o slug real vem da sessão autenticada). */
const SLUG = "marketingglobal"

const PAGINA_TAM = 100
const PAGINAS_MAX = 10

// ============================================================================
// Estado da publicação (espelho exato do enum `publicacoes.status` do schema)
// ============================================================================

type StatusPublicacao =
  | "agendada"
  | "publicando"
  | "publicada"
  | "falha_publish"
  | "manual_pendente"
  | "cancelada"

/** Chips por status — os cinco do UC-04 + `publicando` (worker t13, futuro). */
const STATUS_VISIVEIS: Record<StatusPublicacao, { label: string; color: "info" | "secondary" | "success" | "error" | "warning" | "default" }> = {
  agendada: { label: "Agendada", color: "info" },
  manual_pendente: { label: "Manual pendente", color: "warning" },
  publicada: { label: "Publicada", color: "success" },
  falha_publish: { label: "Falha de publicação", color: "error" },
  cancelada: { label: "Cancelada", color: "default" },
  publicando: { label: "Publicando", color: "secondary" },
}

function ehStatusPublicacao(valor: string): valor is StatusPublicacao {
  return Object.keys(STATUS_VISIVEIS).includes(valor)
}

interface PublicacaoRow {
  id: number
  pecaId: number
  canalId: number
  agendadoPara: string | null
  status: string | null
  urlPublicada: string | null
  shortlink: string | null
}

interface PecaRow {
  id: number
  rev: number
  formato: string | null
  status: string | null
}

interface CanalRow {
  id: number
  tipo: string
  nome: string
  janelaPadrao: string | null
}

interface Paginacao<T> {
  items: T[]
  total?: number
  page?: number
  pageSize?: number
}

/** Respostas dos endpoints do módulo agenda (contratos de agenda.service.ts). */
interface ResultadoAgendar {
  publicacaoId: number | null
  pecaId: number
  canalId: number
  agendadoPara: string
  status: "agendada"
  shortCode: string
}

interface ResultadoPack {
  downloadUrl: string
  nomeArquivo: string
  novo: boolean
  rev: number
}

interface ResultadoLoteJanela {
  canalId: number
  agendadoPara: string
  agendadas: ResultadoAgendar[]
  ignoradas: number[]
  falhas: Array<{ pecaId: number; codigo: string; motivo: string }>
}

// ============================================================================
// Helpers de erro (padrão ProducaoScreen — details.motivo tem prioridade)
// ============================================================================

/** Mensagem legível de erro vinda do ApiClientError do back. */
function textoDoErro(erro: unknown): string {
  if (erro && typeof erro === "object") {
    const bruto = erro as { message?: unknown; details?: unknown }
    const d = bruto.details
    if (d && typeof d === "object") {
      const motivo = (d as { motivo?: unknown }).motivo
      if (typeof motivo === "string" && motivo.trim().length > 0) return motivo.trim()
      const interna = (d as { details?: { motivo?: unknown } }).details
      if (interna && typeof interna === "object") {
        const m2 = (interna as { motivo?: unknown }).motivo
        if (typeof m2 === "string" && m2.trim().length > 0) return m2.trim()
      }
    }
    if (typeof bruto.message === "string" && bruto.message.trim().length > 0) {
      const msg = bruto.message.trim()
      if (msg !== "Erro inesperado") return msg
    }
  }
  return "Erro inesperado ao falar com a API."
}

function statusDoErro(erro: unknown): number | undefined {
  return (erro as { status?: number } | null)?.status
}

// ============================================================================
// Janela fixa por canal — espelho CLIENT de apps/api/src/modules/agenda/
// janela.ts apenas para o DEFAULT visível do formulário ("próxima janela do
// canal"). A barreira dura é o servidor: campo vazio ⇒ ele resolve a janela;
// recusa (data passada, sem janela) ⇒ 409/400 com motivo e snap-back.
// ============================================================================

interface JanelaFixaLocal {
  hora: number
  minuto: number
  dias: number[] | null
}

const NOMES_DIA_LOCAL: Readonly<Record<string, number>> = {
  dom: 0, domingo: 0, seg: 1, segunda: 1, segundafeira: 1, ter: 2, terca: 2,
  tercafeira: 2, qua: 3, quarta: 3, quartafeira: 3, qui: 4, quinta: 4,
  quintafeira: 4, sex: 5, sexta: 5, sextafeira: 5, sab: 6, sabado: 6,
}

export function parseJanelaCanal(bruto: string | null | undefined): JanelaFixaLocal | null {
  if (typeof bruto !== "string") return null
  const texto = bruto.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim()
  if (!texto) return null

  let hora: number | null = null
  let minuto = 0
  let restante = texto
  const comDoisPontos = texto.match(/(\d{1,2})\s*:\s*(\d{1,2})/)
  const comH = texto.match(/(\d{1,2})\s*h\s*(\d{1,2})?/)
  if (comDoisPontos) {
    hora = Number(comDoisPontos[1])
    minuto = Number(comDoisPontos[2])
    restante = texto.replace(comDoisPontos[0], " ")
  } else if (comH) {
    hora = Number(comH[1])
    minuto = comH[2] !== undefined ? Number(comH[2]) : 0
    restante = texto.replace(comH[0], " ")
  } else {
    const avulsos = texto.match(/\b\d{1,2}\b/g) ?? []
    const candidatos = avulsos.filter((n) => Number(n) <= 23)
    if (avulsos.length === 1 && candidatos.length === 1) {
      hora = Number(candidatos[0])
      restante = texto.replace(/\b\d{1,2}\b/, " ")
    }
  }
  if (hora === null || !Number.isInteger(hora) || hora < 0 || hora > 23) return null
  if (!Number.isInteger(minuto) || minuto < 0 || minuto > 59) return null

  const dias = new Set<number>()
  for (const token of restante.split(/[\s,/\-]+/)) {
    const t = token.trim()
    if (!t) continue
    const nome = NOMES_DIA_LOCAL[t.replace(/-/g, "")]
    if (nome !== undefined) {
      dias.add(nome)
      continue
    }
    if (/^\d{1,2}$/.test(t)) {
      const iso = Number(t)
      const g = iso === 7 ? 0 : iso >= 1 && iso <= 6 ? iso : null
      if (g !== null) dias.add(g)
    }
  }
  const lista = [...dias].sort((a, b) => a - b)
  return { hora, minuto, dias: lista.length > 0 ? lista : null }
}

export function proximaJanelaLocal(janela: JanelaFixaLocal, aPartir: Date): Date | null {
  if (!(aPartir instanceof Date) || Number.isNaN(aPartir.getTime())) return null
  for (let i = 0; i < 8; i++) {
    const candidato = new Date(
      aPartir.getFullYear(),
      aPartir.getMonth(),
      aPartir.getDate() + i,
      janela.hora,
      janela.minuto,
      0,
      0,
    )
    if (candidato.getTime() < aPartir.getTime()) continue
    if (janela.dias && janela.dias.length > 0 && !janela.dias.includes(candidato.getDay())) {
      continue
    }
    return candidato
  }
  return null
}

/** Default "próxima janela do canal" no formato do input datetime-local. */
function inputDeProximaJanela(canal: CanalRow | undefined, agora: Date): string {
  if (!canal) return ""
  const janela = parseJanelaCanal(canal.janelaPadrao)
  if (!janela) return ""
  const quando = proximaJanelaLocal(janela, agora)
  if (!quando) return ""
  return dateParaInputLocal(quando)
}

// ============================================================================
// Datas do calendário
// ============================================================================

function inicioDoDia(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0)
}

/** Chave local `YYYY-MM-DD` (agrupa chip no dia do calendário). */
function dataParaChave(d: Date): string {
  const y = String(d.getFullYear())
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

/** `Date` → valor de `<input type="datetime-local">` (hora local). */
export function dateParaInputLocal(d: Date): string {
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  return `${dataParaChave(d)}T${hh}:${mm}`
}

/** valor do input datetime-local → `Date` local (inválido → null). */
function inputLocalParaDate(valor: string): Date | null {
  if (!valor) return null
  const d = new Date(valor)
  return Number.isNaN(d.getTime()) ? null : d
}

const DIAS_SEMANA_LABELS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"]

/** Células (datas) visíveis: 7 (semana) ou a grade mensal cobrindo o mês. */
function celulasVisiveis(referencia: Date, visao: "mes" | "semana"): Date[] {
  if (visao === "semana") {
    const domingo = inicioDoDia(referencia)
    domingo.setDate(domingo.getDate() - domingo.getDay())
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(domingo)
      d.setDate(domingo.getDate() + i)
      return d
    })
  }
  const primeiro = new Date(referencia.getFullYear(), referencia.getMonth(), 1)
  const inicio = new Date(primeiro)
  inicio.setDate(primeiro.getDate() - primeiro.getDay())
  const ultimoDiaMes = new Date(referencia.getFullYear(), referencia.getMonth() + 1, 0)
  const cels: Date[] = []
  const cursor = new Date(inicio)
  for (;;) {
    cels.push(new Date(cursor))
    if (cursor.getDay() === 6 && cursor >= inicioDoDia(ultimoDiaMes)) break
    cursor.setDate(cursor.getDate() + 1)
    if (cels.length > 42) break
  }
  return cels
}

function formatarDataHora(bruto: string | Date | null | undefined): string {
  const d = bruto instanceof Date ? bruto : bruto ? new Date(bruto) : null
  if (!d || Number.isNaN(d.getTime())) return "—"
  return d.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

// ============================================================================
// TELA
// ============================================================================

const AgendaScreen: CustomScreenComponent = function AgendaScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`

  const [publicacoes, setPublicacoes] = useState<PublicacaoRow[]>([])
  const [pecas, setPecas] = useState<PecaRow[]>([])
  const [canais, setCanais] = useState<CanalRow[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)

  const [visao, setVisao] = useState<"mes" | "semana">("mes")
  const [referencia, setReferencia] = useState<Date>(() => new Date())

  /** 409/400 de ação: motivo visível, calendário NÃO se move (snap-back). */
  const [recusa, setRecusa] = useState<string | null>(null)
  /** Resumo do lote "próxima janela" (sucesso). */
  const [resultadoLote, setResultadoLote] = useState<ResultadoLoteJanela | null>(null)
  /** Ação em execução — desabilita gatilhos duplicados. */
  const [ocupado, setOcupado] = useState<string | null>(null)

  const [modalAgendar, setModalAgendar] = useState<{
    pecaId: string
    canalId: string
    agendadoPara: string
  } | null>(null)
  const [modalReagendar, setModalReagendar] = useState<{
    publicacaoId: number
    agendadoPara: string
  } | null>(null)
  const [modalPublicado, setModalPublicado] = useState<{
    publicacaoId: number
    urlPublicada: string
  } | null>(null)

  // ---- Carga (CRUD genérico, somente leitura) -----------------------------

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
      setErroCarga("Sessão indisponível — faça login para ver a agenda.")
      return
    }
    setCarregando(true)
    setErroCarga(null)
    try {
      const [listaPublicacoes, listaPecas, listaCanais] = await Promise.all([
        listar<PublicacaoRow>("publicacoes"),
        listar<PecaRow>("pecas"),
        listar<CanalRow>("canais"),
      ])
      setPublicacoes(listaPublicacoes.filter((p) => p && Number.isFinite(Number(p.id))))
      setPecas(listaPecas)
      setCanais(listaCanais)
    } catch (erro) {
      setErroCarga(textoDoErro(erro))
    } finally {
      setCarregando(false)
    }
  }, [bundle, listar])

  useEffect(() => {
    void carregar()
  }, [carregar])

  // ---- Derivações ----------------------------------------------------------

  /** FR-05.1: só peça `aprovada` entra no seletor (revalidado no servidor). */
  const pecasAprovadas = useMemo(
    () => pecas.filter((p) => String(p.status) === "aprovada"),
    [pecas],
  )

  const nomesDeCanal = useMemo(() => {
    const mapa = new Map<number, CanalRow>()
    for (const c of canais) mapa.set(Number(c.id), c)
    return mapa
  }, [canais])

  const rotuloDaPeca = useCallback(
    (pecaId: number) => {
      const peca = pecas.find((p) => Number(p.id) === Number(pecaId))
      return peca ? `Peça ${String(peca.id)} · rev ${String(peca.rev)}` : `Peça ${String(pecaId)}`
    },
    [pecas],
  )

  /** publicações por dia local (chave YYYY-MM-DD), na ordem do agendadoPara. */
  const pubsPorDia = useMemo(() => {
    const mapa = new Map<string, PublicacaoRow[]>()
    for (const pub of publicacoes) {
      if (!pub.agendadoPara) continue
      const quando = new Date(pub.agendadoPara)
      if (Number.isNaN(quando.getTime())) continue
      const chave = dataParaChave(quando)
      const lista = mapa.get(chave) ?? []
      lista.push(pub)
      mapa.set(chave, lista)
    }
    for (const lista of mapa.values()) {
      lista.sort((a, b) => new Date(String(a.agendadoPara)).getTime() - new Date(String(b.agendadoPara)).getTime())
    }
    return mapa
  }, [publicacoes])

  const celulas = useMemo(() => celulasVisiveis(referencia, visao), [referencia, visao])
  const chaveHoje = dataParaChave(new Date())

  const irPara = useCallback((delta: number) => {
    setReferencia((atual) => {
      const proximo = new Date(atual)
      if (visao === "mes") proximo.setMonth(proximo.getMonth() + delta)
      else proximo.setDate(proximo.getDate() + delta * 7)
      return proximo
    })
  }, [visao])

  // ---- Ação: agendar novo (POST /agenda/agendar) ----------------------------

  const abrirAgendar = useCallback(() => {
    setRecusa(null)
    const primeiroCanal = canais[0]
    setModalAgendar({
      pecaId: "",
      canalId: primeiroCanal ? String(primeiroCanal.id) : "",
      agendadoPara: inputDeProximaJanela(primeiroCanal, new Date()),
    })
  }, [canais])

  const mudarCanalNoModal = useCallback(
    (canalId: string) => {
      setModalAgendar((atual) => {
        if (!atual) return atual
        const canal = nomesDeCanal.get(Number(canalId))
        return { ...atual, canalId, agendadoPara: inputDeProximaJanela(canal, new Date()) }
      })
    },
    [nomesDeCanal],
  )

  const confirmarAgendar = useCallback(async () => {
    if (!bundle || !modalAgendar) return
    if (!modalAgendar.pecaId || !modalAgendar.canalId) {
      setRecusa("Escolha a peça aprovada e o canal antes de agendar.")
      return
    }
    setOcupado("agendar")
    setRecusa(null)
    try {
      const corpo: Record<string, unknown> = {
        pecaId: Number(modalAgendar.pecaId),
        canalId: Number(modalAgendar.canalId),
      }
      const quando = inputLocalParaDate(modalAgendar.agendadoPara)
      if (quando) corpo.agendadoPara = quando.toISOString()
      await bundle.http.request<ResultadoAgendar>("POST", "/agenda/agendar", {
        body: corpo,
        auth: "access",
      })
      // Sem otimista: o calendário só vê a publicação após a resposta, na
      // revalidação da lista (servidor é a fonte).
      setModalAgendar(null)
      await carregar()
    } catch (erro) {
      const st = statusDoErro(erro)
      if (st === 409 || st === 404 || st === 400) {
        setRecusa(textoDoErro(erro)) // snap-back: nada foi movido/added
      } else {
        setErroCarga(textoDoErro(erro))
      }
    } finally {
      setOcupado(null)
    }
  }, [bundle, modalAgendar, carregar])

  // ---- Ação: reagendar (POST /agenda/reagendar) -----------------------------

  const confirmarReagendar = useCallback(async () => {
    if (!bundle || !modalReagendar) return
    const quando = inputLocalParaDate(modalReagendar.agendadoPara)
    if (!quando) {
      setRecusa("Escolha a nova data/hora (formato ISO válido).")
      return
    }
    setOcupado(`reagendar-${String(modalReagendar.publicacaoId)}`)
    setRecusa(null)
    try {
      await bundle.http.request("POST", "/agenda/reagendar", {
        body: { publicacaoId: modalReagendar.publicacaoId, agendadoPara: quando.toISOString() },
        auth: "access",
      })
      setModalReagendar(null)
      await carregar()
    } catch (erro) {
      const st = statusDoErro(erro)
      if (st === 409 || st === 404 || st === 400) {
        setRecusa(textoDoErro(erro)) // item fica no dia atual (snap-back)
      } else {
        setErroCarga(textoDoErro(erro))
      }
    } finally {
      setOcupado(null)
    }
  }, [bundle, modalReagendar, carregar])

  // ---- Ação: baixar pack (POST /agenda/manualpack/:id + download) ----------

  const baixarPack = useCallback(
    async (publicacaoId: number) => {
      if (!bundle) return
      setOcupado(`pack-${String(publicacaoId)}`)
      setRecusa(null)
      try {
        // Gera/valida com regeneração; rev != aprovada → 409 com motivo.
        const pack = await bundle.http.request<ResultadoPack>(
          "POST",
          `/agenda/manualpack/${String(publicacaoId)}`,
          { auth: "access" },
        )
        const token = bundle.getAccessToken?.() ?? null
        const resposta = await fetch(pack.downloadUrl, {
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        })
        if (!resposta.ok) {
          setRecusa(`Falha ao baixar o pack (HTTP ${String(resposta.status)}).`)
          return
        }
        const blob = await resposta.blob()
        const url = URL.createObjectURL(blob)
        const a = document.createElement("a")
        a.href = url
        a.download = pack.nomeArquivo || `manualpack-${String(publicacaoId)}.zip`
        document.body.appendChild(a)
        a.click()
        a.remove()
        URL.revokeObjectURL(url)
      } catch (erro) {
        const st = statusDoErro(erro)
        if (st === 409 || st === 404 || st === 400) {
          setRecusa(textoDoErro(erro))
        } else {
          setErroCarga(textoDoErro(erro))
        }
      } finally {
        setOcupado(null)
      }
    },
    [bundle],
  )

  // ---- Ação: marcar como publicado (POST /agenda/marcar-publicado) ----------

  const confirmarMarcarPublicado = useCallback(async () => {
    if (!bundle || !modalPublicado) return
    const url = modalPublicado.urlPublicada.trim()
    if (!url || !/^https?:\/\//i.test(url)) {
      setRecusa("Informe a URL pública da publicação (http/https).")
      return
    }
    setOcupado(`publicado-${String(modalPublicado.publicacaoId)}`)
    setRecusa(null)
    try {
      await bundle.http.request("POST", "/agenda/marcar-publicado", {
        body: { publicacaoId: modalPublicado.publicacaoId, urlPublicada: url },
        auth: "access",
      })
      setModalPublicado(null)
      await carregar()
    } catch (erro) {
      const st = statusDoErro(erro)
      if (st === 409 || st === 404 || st === 400) {
        setRecusa(textoDoErro(erro)) // publicação não vira "publicada" na UI
      } else {
        setErroCarga(textoDoErro(erro))
      }
    } finally {
      setOcupado(null)
    }
  }, [bundle, modalPublicado, carregar])

  // ---- Ação: lote "postar tudo aprovado na próxima janela" ------------------

  const postarTudoNaJanela = useCallback(
    async (canalId: number) => {
      if (!bundle) return
      setOcupado(`lote-${String(canalId)}`)
      setRecusa(null)
      setResultadoLote(null)
      try {
        const lote = await bundle.http.request<ResultadoLoteJanela>(
          "POST",
          "/agenda/proxima-janela",
          { body: { canalId }, auth: "access" },
        )
        setResultadoLote(lote ?? null)
        await carregar()
      } catch (erro) {
        const st = statusDoErro(erro)
        if (st === 409 || st === 404 || st === 400) {
          setRecusa(textoDoErro(erro))
        } else {
          setErroCarga(textoDoErro(erro))
        }
      } finally {
        setOcupado(null)
      }
    },
    [bundle, carregar],
  )

  // ---- Render ----------------------------------------------------------------------------

  return (
    <Box sx={{ p: { xs: 1.5, md: 2 }, maxWidth: 1280, mx: "auto" }} data-testid="agenda-screen">
      <Stack
        direction={{ xs: "column", md: "row" }}
        spacing={1.5}
        alignItems={{ md: "center" }}
        justifyContent="space-between"
        sx={{ mb: 2 }}
      >
        <Box>
          <Typography variant="h5" fontWeight={900} data-testid="titulo-agenda">
            Agenda
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Janela fixa por canal · ManualPack · marcar publicado (UC-04)
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} alignItems="center" sx={{ flexWrap: "wrap", rowGap: 0.5 }}>
          <ToggleButtonGroup
            size="small"
            exclusive
            value={visao}
            onChange={(_, novo: "mes" | "semana") => {
              if (novo) setVisao(novo)
            }}
            aria-label="Visão do calendário"
          >
            <ToggleButton value="mes" data-testid="visao-mes">
              Mês
            </ToggleButton>
            <ToggleButton value="semana" data-testid="visao-semana">
              Semana
            </ToggleButton>
          </ToggleButtonGroup>
          <IconButton size="small" onClick={() => irPara(-1)} aria-label="Período anterior" data-testid="nav-anterior">
            <ChevronLeftRoundedIcon />
          </IconButton>
          <Button size="small" onClick={() => setReferencia(new Date())} data-testid="nav-hoje">
            Hoje
          </Button>
          <IconButton size="small" onClick={() => irPara(1)} aria-label="Próximo período" data-testid="nav-proximo">
            <ChevronRightRoundedIcon />
          </IconButton>
          <Button
            size="small"
            startIcon={<RefreshRoundedIcon />}
            onClick={() => void carregar()}
            data-testid="botao-atualizar"
            disabled={carregando}
          >
            Atualizar
          </Button>
          <Button
            size="small"
            variant="contained"
            startIcon={<PostAddRoundedIcon />}
            onClick={abrirAgendar}
            data-testid="botao-agendar-novo"
          >
            Agendar novo
          </Button>
        </Stack>
      </Stack>

      {carregando && (
        <Box sx={{ display: "flex", justifyContent: "center", py: 4 }}>
          <CircularProgress size={22} data-testid="loading-spinner" />
        </Box>
      )}

      {!carregando && erroCarga && (
        <Alert severity="error" sx={{ mb: 2 }} data-testid="erro-carga">
          {erroCarga}
        </Alert>
      )}

      {/* Motivo de recusa (409/400) — visível; nada foi movido no calendário. */}
      {recusa && (
        <Alert
          severity="warning"
          sx={{ mb: 2 }}
          data-testid="recusa-alert"
          onClose={() => setRecusa(null)}
        >
          {recusa}
        </Alert>
      )}

      {resultadoLote && (
        <Alert severity="success" sx={{ mb: 2 }} data-testid="lote-resultado" onClose={() => setResultadoLote(null)}>
          <Typography variant="body2" data-testid="lote-resumo">
            {`Lote no canal: ${String(resultadoLote.agendadas.length)} agendada(s) para ${formatarDataHora(resultadoLote.agendadoPara)}` +
              `${resultadoLote.ignoradas.length > 0 ? ` · ${String(resultadoLote.ignoradas.length)} ignorada(s) (já ativas)` : ""}` +
              `${resultadoLote.falhas.length > 0 ? ` · ${String(resultadoLote.falhas.length)} falha(s)` : ""}`}
          </Typography>
          {resultadoLote.falhas.length > 0 && (
            <ul data-testid="lote-falhas">
              {resultadoLote.falhas.map((f) => (
                <li key={`falha-${String(f.pecaId)}`}>{`Peça ${String(f.pecaId)}: ${f.motivo}`}</li>
              ))}
            </ul>
          )}
        </Alert>
      )}

      {/* Postar tudo aprovado na próxima janela — um botão por canal (FR-05.2) */}
      {!carregando && canais.length > 0 && (
        <Paper variant="outlined" sx={{ p: 1.25, mb: 2 }} data-testid="lote-canais">
          <Typography variant="overline" color="text.secondary">
            Lote por canal — próxima janela
          </Typography>
          <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 1 }}>
            {canais.map((canal) => (
              <Tooltip
                key={`lote-${String(canal.id)}`}
                title={canal.janelaPadrao ? `Janela: ${canal.janelaPadrao}` : "Canal sem janela padrão"}
              >
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<UploadRoundedIcon />}
                  onClick={() => void postarTudoNaJanela(Number(canal.id))}
                  disabled={ocupado !== null}
                  data-testid={`botao-lote-canal-${String(canal.id)}`}
                >
                  {`Postar aprovado · ${canal.nome}`}
                </Button>
              </Tooltip>
            ))}
          </Stack>
        </Paper>
      )}

      {/* Calendário mês/semana */}
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: "repeat(7, minmax(0, 1fr))",
          gap: 0.75,
        }}
        data-testid="calendario"
      >
        {DIAS_SEMANA_LABELS.map((rotulo) => (
          <Typography key={rotulo} variant="caption" align="center" color="text.secondary" fontWeight={700}>
            {rotulo}
          </Typography>
        ))}
        {celulas.map((dia) => {
          const chave = dataParaChave(dia)
          const doDia = pubsPorDia.get(chave) ?? []
          const hoje = chave === chaveHoje
          const doMes = dia.getMonth() === referencia.getMonth()
          return (
            <Paper
              key={chave}
              variant="outlined"
              sx={{
                minHeight: visao === "semana" ? 160 : 92,
                p: 0.75,
                borderColor: hoje ? "primary.main" : "divider",
                opacity: doMes ? 1 : 0.55,
                bgcolor: hoje ? "action.selected" : "background.paper",
              }}
              data-testid={`dia-${chave}`}
            >
              <Typography variant="caption" fontWeight={hoje ? 900 : 600} data-testid={`rotulo-dia-${chave}`}>
                {String(dia.getDate())}
              </Typography>
              <Stack spacing={0.5} sx={{ mt: 0.25 }}>
                {doDia.map((pub) => {
                  const status = String(pub.status ?? "")
                  const conhecido = ehStatusPublicacao(status)
                  const meta = conhecido ? STATUS_VISIVEIS[status] : null
                  const podeReagendar = status === "agendada"
                  // publicada/publicando/cancelada: READONLY — nenhum botão.
                  const markavel = conhecido && (status === "agendada" || status === "manual_pendente" || status === "falha_publish")
                  return (
                    <Box
                      key={`pub-${String(pub.id)}`}
                      sx={{ display: "flex", alignItems: "center", gap: 0.25, flexWrap: "wrap" }}
                      data-testid={`publicacao-${String(pub.id)}`}
                    >
                      <Tooltip title={`${rotuloDaPeca(Number(pub.pecaId))} · ${nomesDeCanal.get(Number(pub.canalId))?.nome ?? `Canal ${String(pub.canalId)}`} · ${formatarDataHora(pub.agendadoPara)}`}>
                        <Chip
                          size="small"
                          label={`${rotuloDaPeca(Number(pub.pecaId))} · ${meta?.label ?? (status || "sem status")}`}
                          color={meta?.color ?? "default"}
                          variant={status === "publicada" ? "filled" : "outlined"}
                          data-testid={`chip-${String(pub.id)}`}
                        />
                      </Tooltip>
                      {conhecido && podeReagendar && (
                        <IconButton
                          size="small"
                          onClick={() => {
                            setRecusa(null)
                            const quando = pub.agendadoPara ? new Date(pub.agendadoPara) : new Date()
                            setModalReagendar({
                              publicacaoId: Number(pub.id),
                              agendadoPara: dateParaInputLocal(Number.isNaN(quando.getTime()) ? new Date() : quando),
                            })
                          }}
                          disabled={ocupado !== null}
                          aria-label={`Reagendar publicação ${String(pub.id)}`}
                          data-testid={`botao-reagendar-${String(pub.id)}`}
                        >
                          <ScheduleRoundedIcon fontSize="small" />
                        </IconButton>
                      )}
                      {conhecido && (podeReagendar || pub.status === "manual_pendente" || pub.status === "falha_publish") && (
                        <IconButton
                          size="small"
                          onClick={() => void baixarPack(Number(pub.id))}
                          disabled={ocupado !== null}
                          aria-label={`Baixar pack da publicação ${String(pub.id)}`}
                          data-testid={`botao-pack-${String(pub.id)}`}
                        >
                          {ocupado === `pack-${String(pub.id)}` ? <CircularProgress size={14} /> : <DownloadRoundedIcon fontSize="small" />}
                        </IconButton>
                      )}
                      {conhecido && markavel && (
                        <IconButton
                          size="small"
                          onClick={() => {
                            setRecusa(null)
                            setModalPublicado({ publicacaoId: Number(pub.id), urlPublicada: "" })
                          }}
                          disabled={ocupado !== null}
                          aria-label={`Marcar como publicada a publicação ${String(pub.id)}`}
                          data-testid={`botao-marcar-publicado-${String(pub.id)}`}
                        >
                          <EventAvailableRoundedIcon fontSize="small" />
                        </IconButton>
                      )}
                      {status === "publicada" && pub.urlPublicada && (
                        <Typography variant="caption" color="text.secondary" data-testid={`url-publicada-${String(pub.id)}`} noWrap sx={{ maxWidth: "100%" }}>
                          {pub.urlPublicada}
                        </Typography>
                      )}
                    </Box>
                  )
                })}
              </Stack>
            </Paper>
          )
        })}
      </Box>

      <Divider sx={{ my: 2 }} />
      <Typography variant="caption" color="text.secondary" data-testid="rodape-regras">
        Só peça aprovada agenda (barreira no servidor) · publicada é imutável · sem optimistic UI: 409 mantém o item no lugar com o motivo.
      </Typography>

      {/* Modal: agendar novo */}
      <Dialog open={modalAgendar !== null} onClose={() => setModalAgendar(null)} maxWidth="sm" fullWidth>
        <DialogTitle>Agendar publicação</DialogTitle>
        <DialogContent>
          {modalAgendar && (
            <Stack spacing={2} sx={{ mt: 0.5 }}>
              <Box>
                <Typography variant="body2" fontWeight={700} sx={{ mb: 0.5 }}>
                  Peça aprovada
                </Typography>
                <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }} data-testid="seletor-pecas">
                  {pecasAprovadas.length === 0 && (
                    <Typography variant="body2" color="text.secondary" data-testid="sem-peca-aprovada">
                      Nenhuma peça aprovada disponível para agendar.
                    </Typography>
                  )}
                  {pecasAprovadas.map((peca) => {
                    const ativo = modalAgendar.pecaId === String(peca.id)
                    return (
                      <Chip
                        key={`peca-${String(peca.id)}`}
                        label={`${rotuloDaPeca(Number(peca.id))}${peca.formato ? ` · ${peca.formato}` : ""}`}
                        color={ativo ? "primary" : "default"}
                        variant={ativo ? "filled" : "outlined"}
                        onClick={() => setModalAgendar((a) => (a ? { ...a, pecaId: String(peca.id) } : a))}
                        data-testid={`chip-peca-${String(peca.id)}`}
                      />
                    )
                  })}
                </Box>
              </Box>
              <Box>
                <Typography variant="body2" fontWeight={700} sx={{ mb: 0.5 }}>
                  Canal
                </Typography>
                <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 0.75 }} data-testid="seletor-canais">
                  {canais.map((canal) => {
                    const ativo = modalAgendar.canalId === String(canal.id)
                    return (
                      <Chip
                        key={`canal-${String(canal.id)}`}
                        label={`${canal.nome}${canal.janelaPadrao ? ` · ${canal.janelaPadrao}` : ""}`}
                        color={ativo ? "primary" : "default"}
                        variant={ativo ? "filled" : "outlined"}
                        onClick={() => mudarCanalNoModal(String(canal.id))}
                        data-testid={`chip-canal-${String(canal.id)}`}
                      />
                    )
                  })}
                </Stack>
              </Box>
              <Box>
                <Typography variant="body2" fontWeight={700} sx={{ mb: 0.5 }}>
                  Data/hora
                </Typography>
                <input
                  type="datetime-local"
                  aria-label="Agendado para"
                  data-testid="input-agendado-para"
                  value={modalAgendar.agendadoPara}
                  onChange={(e) =>
                    setModalAgendar((a) => (a ? { ...a, agendadoPara: e.target.value } : a))
                  }
                  style={{ padding: 8, borderRadius: 6, border: "1px solid #999", fontSize: 14 }}
                />
                <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
                  Default: próxima janela do canal. Vazio: o servidor usa a janela do canal.
                </Typography>
              </Box>
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalAgendar(null)} data-testid="botao-cancelar-agendar">
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void confirmarAgendar()}
            disabled={ocupado !== null}
            data-testid="botao-confirmar-agendar"
          >
            {ocupado === "agendar" ? "Agendando…" : "Agendar"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Modal: reagendar */}
      <Dialog open={modalReagendar !== null} onClose={() => setModalReagendar(null)} maxWidth="xs" fullWidth>
        <DialogTitle>Reagendar publicação</DialogTitle>
        <DialogContent>
          {modalReagendar && (
            <Box>
              <Typography variant="body2" fontWeight={700} sx={{ mb: 0.5 }}>
                Nova data/hora
              </Typography>
              <input
                type="datetime-local"
                aria-label="Nova data/hora"
                data-testid="input-nova-data"
                value={modalReagendar.agendadoPara}
                onChange={(e) =>
                  setModalReagendar((a) => (a ? { ...a, agendadoPara: e.target.value } : a))
                }
                style={{ padding: 8, borderRadius: 6, border: "1px solid #999", fontSize: 14 }}
              />
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalReagendar(null)} data-testid="botao-cancelar-reagendar">
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void confirmarReagendar()}
            disabled={ocupado !== null}
            data-testid="botao-confirmar-reagendar"
          >
            {ocupado?.startsWith("reagendar") ? "Salvando…" : "Reagendar"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Modal: marcar como publicado */}
      <Dialog open={modalPublicado !== null} onClose={() => setModalPublicado(null)} maxWidth="sm" fullWidth>
        <DialogTitle>Marcar como publicado</DialogTitle>
        <DialogContent>
          {modalPublicado && (
            <Box>
              <Typography variant="body2" fontWeight={700} sx={{ mb: 0.5 }}>
                URL publicada
              </Typography>
              <input
                type="url"
                aria-label="URL publicada"
                data-testid="input-url-publicada"
                placeholder="https://youtube.com/watch?v=..."
                value={modalPublicado.urlPublicada}
                onChange={(e) =>
                  setModalPublicado((a) => (a ? { ...a, urlPublicada: e.target.value } : a))
                }
                style={{ padding: 8, borderRadius: 6, border: "1px solid #999", fontSize: 14, width: "100%" }}
              />
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
                Grava a URL e fecha o ciclo (peça agendada → publicada). URL não-http(s) é recusada pelo servidor.
              </Typography>
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalPublicado(null)} data-testid="botao-cancelar-publicado">
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void confirmarMarcarPublicado()}
            disabled={ocupado !== null}
            data-testid="botao-confirmar-publicado"
          >
            {ocupado?.startsWith("publicado") ? "Gravando…" : "Marcar publicado"}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}

export default AgendaScreen
