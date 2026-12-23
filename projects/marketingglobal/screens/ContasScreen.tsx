/**
 * ContasScreen — tela custom `/contas` do Marketing Global
 * (macro #11, subtarefa 5 — REQ-F-027/REQ-NF-001).
 *
 * Gestão de contas externas sobre o cofre:
 * - lista multi-conta por tipo (duas contas YouTube coexistem — sem filtro
 *   de tipo na carga);
 * - badge de `statusCredencial` (desconectada/conectada/expirada/erro) +
 *   `verificadoEm` formatado por conta;
 * - ações: Nova conta (CRUD genérico, só label/canalTipo/scopes), Conectar
 *   (contas youtube → EXCLUSIVAMENTE o fluxo OAuth por REDIRECT de página —
 *   GET /contas/:id/youtube/authorize, precedido de um passo-a-passo curto em
 *   pt-BR sobre a tela do Google e a escolha da conta; não há caminho manual
 *   para YouTube. Demais tipos → dialog com campo único de credencial),
 *   Testar conexão
 *   (resultado detalhado: escopos, quota restante, canal vinculado),
 *   Desconectar;
 * - o segredo existe por um instante: sai UMA única vez no
 *   `POST /api/contas/:id/conectar` e nunca é ecoado na tela, mantido em
 *   estado após a resposta ou gravado em storage (`credencialRef` aparece
 *   apenas como "no cofre" quando definido).
 *
 * Harness: mesmos padrões de AprovacaoScreen/ProducaoScreen — `useApi` para
 * o bundle autenticado, `useAuth` para slug/perfil, carga pelo CRUD genérico
 * paginado, ações pelos endpoints dedicados do módulo contas (seq 1–2).
 * Registro via `screens/registry.ts` (autodescoberta, sem tocar o core).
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
  Paper,
  Stack,
  TextField,
  Typography,
} from "@mui/material"
import AddCircleOutlineRoundedIcon from "@mui/icons-material/AddCircleOutlineRounded"
import LinkRoundedIcon from "@mui/icons-material/LinkRounded"
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded"
import type { CustomScreenComponent } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-contas"

const SLUG = "marketingglobal"

const PAGINA_TAM = 100
const PAGINAS_MAX = 10

// ---------------------------------------------------------------------------
// Tipos (linhas camelCase do CRUD genérico — espelho de schema.ts/contas)
// ---------------------------------------------------------------------------

interface ContaRow {
  id: number
  canalTipo: string
  label: string
  /**
   * Escopos aprovados OU texto de diagnóstico JSON persistido pelo teste de
   * conexão real (canal + quota — contrato do TestadorYoutubeOAuth, sem
   * segredo). Parse defensivo no cartão; nunca é renderizado cru.
   */
  scopes: string | null
  statusCredencial: string | null
  verificadoEm: string | number | Date | null
  /** PONTEIRO do cofre — usado só para habilitar ações; nunca renderizado. */
  credencialRef: string | null
}

interface Paginacao<T> {
  items?: T[]
  total?: number
}

/** Resposta do POST /api/contas/:id/conectar (ContaPublica + metadados). */
interface ResultadoConectar {
  conta?: Partial<ContaRow>
}

/** Resposta do POST /api/contas/:id/teste-conexao (status persistido).
 *  Aditivos t13: canal público confirmado + quota restante + aviso estático. */
interface ResultadoTeste {
  status: string
  verificadoEm: string | number | Date
  motivo: string | null
  canal?: { id: string; titulo: string; avatar: string | null } | null
  quotaRestante?: number | null
  aviso?: string | null
}

/** Resposta do GET /api/contas/:id/youtube/authorize (URL de consentimento). */
interface ResultadoAuthorize {
  url?: string
}

/**
 * Metadados públicos do canal vindos do `diagnostico` persistido na coluna
 * `scopes` (texto de diagnóstico do teste de conexão — JSON sem segredo,
 * contrato do TestadorYoutubeOAuth). Parse defensivo: texto inválido/ausente
 * vira `{}` (a tela nunca quebra por diagnóstico).
 */
interface DiagnosticoCanal {
  canal?: { titulo?: unknown; avatar?: unknown } | null
  quota?: { restante?: unknown } | null
  escopos?: unknown
}

function parseDiagnostico(texto: string | null): DiagnosticoCanal {
  if (typeof texto !== "string" || texto.trim().length === 0) return {}
  try {
    const bruto: unknown = JSON.parse(texto)
    return bruto && typeof bruto === "object" ? (bruto as DiagnosticoCanal) : {}
  } catch {
    return {}
  }
}

/** `true` quando o texto é JSON de objeto (diagnóstico persistido pelo back). */
function parseDiagnosticoContemChaves(texto: string | null): boolean {
  if (typeof texto !== "string" || texto.trim().length === 0) return false
  try {
    const bruto: unknown = JSON.parse(texto)
    return Boolean(bruto) && typeof bruto === "object" && !Array.isArray(bruto)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Vocabulário de exibência (nunca valores de segredo)
// ---------------------------------------------------------------------------

const TIPOS_CONTA: Array<{ value: string; label: string }> = [
  { value: "youtube", label: "YouTube" },
  { value: "instagram", label: "Instagram" },
  { value: "tiktok", label: "TikTok" },
  { value: "linkedin", label: "LinkedIn" },
]

const ROTULO_STATUS: Record<string, string> = {
  desconectada: "Desconectada",
  conectada: "Conectada",
  expirada: "Expirada",
  erro: "Erro",
}

const COR_STATUS: Record<string, "default" | "success" | "warning" | "error"> = {
  desconectada: "default",
  conectada: "success",
  expirada: "warning",
  erro: "error",
}

function rotuloTipo(tipo: string): string {
  return TIPOS_CONTA.find((t) => t.value === tipo)?.label ?? tipo
}

/** `verificadoEm` legível em pt-BR; ausente/inválido é "—" (honesto). */
function verificadoTexto(valor: ContaRow["verificadoEm"]): string {
  if (valor === null || valor === undefined || valor === "") return "—"
  const d = valor instanceof Date ? valor : new Date(valor)
  if (Number.isNaN(d.getTime())) return "—"
  return d.toLocaleString("pt-BR")
}

/** O ponteiro do cofre vira apenas um booleano de exibência: "no cofre". */
function temCredencial(conta: ContaRow): boolean {
  return typeof conta.credencialRef === "string" && conta.credencialRef.trim().length > 0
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
      if (status === 403) return "Somente admin gerencia contas e credenciais (403)."
      return `A API respondeu ${String(status)}.`
    }
  }
  return "Erro inesperado ao falar com a API."
}

interface Feedback {
  tipo: "ok" | "erro" | "info"
  titulo: string
  /** Linha extra de detalhe (ex.: quota restante, canal vinculado, escopos). */
  detalhe?: string
}

interface ModalNovaState {
  canalTipo: string
  label: string
  scopes: string
}

/**
 * Modal do fluxo Conectar (demais tipos): a credencial mora AQUI enquanto o
 * usuário digita e é destruída quando o modal fecha (sucesso OU erro da
 * resposta) — nada de segredo sobrevivendo em estado, DOM ou storage após a
 * resposta. Contas youtube NÃO passam por aqui: conectam via redirect OAuth
 * de página inteira (sem credencial no front).
 */
interface ModalConectarState {
  contaId: number
  contaLabel: string
  credencial: string
}

// ---------------------------------------------------------------------------
// Linha da conta
// ---------------------------------------------------------------------------

interface CartaoContaProps {
  conta: ContaRow
  ehAdmin: boolean
  ocupado: boolean
  onConectar: (conta: ContaRow) => void
  onTestar: (conta: ContaRow) => void
  onDesconectar: (conta: ContaRow) => void
}

/**
 * Avatar público do canal (dados do teste de conexão, nunca credencial).
 * Só renderiza quando há `avatar` no diagnóstico; a URL vem do Google e não
 * carrega token — sem segredo algum neste caminho.
 */
function AvatarCanal({ src, titulo }: { src: string; titulo: string }) {
  return (
    <Box
      component="img"
      src={src}
      alt={`Canal ${titulo}`}
      sx={{ width: 24, height: 24, borderRadius: "50%", flexShrink: 0 }}
      data-testid="avatar-canal"
    />
  )
}

function CartaoConta({ conta, ehAdmin, ocupado, onConectar, onTestar, onDesconectar }: CartaoContaProps) {
  const status = conta.statusCredencial ?? "desconectada"
  const cor = COR_STATUS[status] ?? "default"
  const refNoCofre = temCredencial(conta)
  // Diagnóstico público persistido no teste de conexão (JSON na coluna
  // `scopes`) — canal vinculado + quota; parse defensivo, nunca quebra a tela.
  const diag = parseDiagnostico(conta.scopes)
  // `true` quando o texto é um JSON de diagnóstico (o cartão então exibe
  // canal/quota estruturados e NÃO ecoa o JSON cru); texto não-JSON (ex.
  // "youtube.upload" digitado no cadastro) continua exibido como antes.
  const diagValido = conta.scopes !== null && parseDiagnosticoContemChaves(conta.scopes)
  const canalTitulo =
    typeof diag.canal?.titulo === "string" && diag.canal.titulo.trim().length > 0
      ? diag.canal.titulo.trim()
      : null
  const canalAvatar =
    typeof diag.canal?.avatar === "string" && diag.canal.avatar.trim().length > 0
      ? diag.canal.avatar.trim()
      : null
  const quotaRestante =
    diag.quota && typeof diag.quota.restante === "number" ? diag.quota.restante : null
  const statusConectada = status === "conectada"
  // Contas youtube conectam pelo OAuth (redirect de página, sem credencial no
  // front); demais tipos mantêm o dialog de credencial como via secundária
  // (debug/admin). Reconectar (expirada/erro) reabre o consentimento.
  const ehYoutube = conta.canalTipo === "youtube"
  // Habilita/desabilita por status: reconectar só faz sentido fora de
  // "conectada"; testar/desconectar exigem ponteiro no cofre.
  const podeConectar = ehAdmin && status !== "conectada" && !ocupado
  const podeTestar = ehAdmin && refNoCofre && !ocupado
  const podeDesconectar = ehAdmin && refNoCofre && !ocupado

  return (
    <Paper variant="outlined" data-testid={`cartao-conta-${String(conta.id)}`} sx={{ p: 1.5 }}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700, wordBreak: "break-word" }} data-testid={`rotulo-conta-${String(conta.id)}`}>
          {conta.label}
        </Typography>
        <Chip
          size="small"
          label={
            statusConectada && conta.canalTipo === "youtube"
              ? "Conectada (upload + analytics)"
              : ROTULO_STATUS[status] ?? status
          }
          color={cor === "error" ? "error" : cor}
          data-testid={`badge-status-${String(conta.id)}`}
          sx={{ height: 22, fontWeight: 700 }}
        />
      </Stack>
      {canalTitulo ? (
        <Stack direction="row" alignItems="center" spacing={0.75} sx={{ mt: 0.5 }} data-testid={`canal-conta-${String(conta.id)}`}>
          {canalAvatar ? <AvatarCanal src={canalAvatar} titulo={canalTitulo} /> : null}
          <Typography variant="caption" color="text.secondary" data-testid={`canal-titulo-${String(conta.id)}`}>
            Canal: {canalTitulo}
          </Typography>
        </Stack>
      ) : null}
      {quotaRestante !== null ? (
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.25 }} data-testid={`quota-conta-${String(conta.id)}`}>
          Quota restante: {quotaRestante}
        </Typography>
      ) : null}
      {status === "expirada" || status === "erro" ? (
        <Typography
          variant="caption"
          color={status === "expirada" ? "warning.main" : "error.main"}
          display="block"
          sx={{ mt: 0.25 }}
          data-testid={`aviso-reconectar-${String(conta.id)}`}
        >
          {status === "expirada"
            ? "Credencial expirada — reconecte para continuar publicando."
            : "Último teste falhou — reconecte para restaurar a conexão."}
        </Typography>
      ) : null}
      <Stack direction="row" spacing={1.5} sx={{ mt: 0.5, flexWrap: "wrap", gap: 0.5 }} alignItems="center">
        <Typography variant="caption" color="text.secondary" data-testid={`tipo-conta-${String(conta.id)}`}>
          Tipo: {rotuloTipo(conta.canalTipo)}
        </Typography>
        <Typography variant="caption" color="text.secondary" data-testid={`verificado-conta-${String(conta.id)}`}>
          Verificado em: {verificadoTexto(conta.verificadoEm)}
        </Typography>
        {refNoCofre ? (
          <Chip
            size="small"
            variant="outlined"
            label="no cofre"
            data-testid={`cofre-conta-${String(conta.id)}`}
            sx={{ height: 20, fontSize: 11 }}
          />
        ) : null}
      </Stack>
      {/* `scopes` cru só quando NÃO é diagnóstico JSON do teste de conexão
          (nesse caso canal/quota já são exibidos estruturadamente acima). */}
      {conta.scopes && !diagValido ? (
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.25 }} data-testid={`scopes-conta-${String(conta.id)}`}>
          Escopos: {conta.scopes}
        </Typography>
      ) : null}
      <Stack direction="row" spacing={1} sx={{ mt: 1 }} alignItems="center">
        <Button
          size="small"
          variant={status === "conectada" ? "outlined" : "contained"}
          disabled={!podeConectar}
          onClick={() => onConectar(conta)}
          data-testid={`botao-conectar-${String(conta.id)}`}
          startIcon={ehYoutube ? <LinkRoundedIcon /> : undefined}
          sx={{ minHeight: 40 }}
        >
          {ehYoutube ? "Conectar com Google" : "Conectar"}
        </Button>
        <Button
          size="small"
          variant="outlined"
          disabled={!podeTestar}
          onClick={() => onTestar(conta)}
          data-testid={`botao-testar-${String(conta.id)}`}
          sx={{ minHeight: 40 }}
        >
          Testar conexão
        </Button>
        <Button
          size="small"
          color="error"
          variant="outlined"
          disabled={!podeDesconectar}
          onClick={() => onDesconectar(conta)}
          data-testid={`botao-desconectar-${String(conta.id)}`}
          sx={{ minHeight: 40 }}
        >
          Desconectar
        </Button>
      </Stack>
    </Paper>
  )
}

// ---------------------------------------------------------------------------
// Retorno OAuth (redirect de página inteira — mobile-first)
// ---------------------------------------------------------------------------

/**
 * Lê `?oauth=done|error` da URL atual. O back só usa redirect de página
 * (GET :id/youtube/authorize → 302 para o Google → callback → retorno à
 * /contas), então não há pop-up de janela — funciona no celular sem
 * bloqueio. O valor é limpo da URL após a leitura (history.replaceState)
 * para o banner não sobreviver a F5.
 */
function leParametroOAuth(): "done" | "error" | null {
  if (typeof window === "undefined") return null
  const bruto = new URLSearchParams(window.location.search).get("oauth")
  return bruto === "done" || bruto === "error" ? bruto : null
}

function limpaParametroOAuth(): void {
  if (typeof window === "undefined") return
  const params = new URLSearchParams(window.location.search)
  if (!params.has("oauth")) return
  params.delete("oauth")
  const query = params.toString()
  const url = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`
  window.history.replaceState(null, "", url)
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

const ContasScreen: CustomScreenComponent = function ContasScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`
  /** Endpoints de credencial são admin-only no back (@Roles("admin")). */
  const ehAdmin = auth?.projeto?.perfil === "admin"
  /**
   * Retorno OAuth (?oauth=done|error) lido UMA única vez no primeiro render
   * (inicializador de estado — imune ao double-mount do StrictMode) e a URL
   * é limpa no mesmo passe (replaceState — o banner não sobrevive a F5).
   */
  const [retornoOAuth] = useState<{ valor: "done" | "error" | null; limpo: boolean }>(() => {
    const valor = leParametroOAuth()
    if (valor !== null) limpaParametroOAuth()
    return { valor, limpo: valor !== null }
  })

  const [contas, setContas] = useState<ContaRow[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  /** "nova" | conectar-<id> | testar-<id> | desconectar-<id>. */
  const [ocupado, setOcupado] = useState<string | null>(null)

  const [modalNova, setModalNova] = useState<ModalNovaState | null>(null)
  const [modalConectar, setModalConectar] = useState<ModalConectarState | null>(null)

  // ---- Carga (CRUD genérico do escopo — leitura; escrita de credencial não passa daqui)

  const carregar = useCallback(async (): Promise<ContaRow[]> => {
    if (!bundle) {
      setCarregando(false)
      setErroCarga("Sessão indisponível — faça login para gerenciar contas.")
      return []
    }
    setCarregando(true)
    setErroCarga(null)
    try {
      const acumulo: ContaRow[] = []
      for (let pagina = 1; pagina <= PAGINAS_MAX; pagina++) {
        const resposta = await bundle.http.request<Paginacao<ContaRow>>(
          "GET",
          `${prefixo}/contas`,
          { query: { page: pagina, pageSize: PAGINA_TAM }, auth: "access" },
        )
        const lote = resposta?.items ?? []
        acumulo.push(...lote)
        const total = typeof resposta?.total === "number" ? resposta.total : acumulo.length
        if (lote.length === 0 || acumulo.length >= total) break
      }
      // Mais recentes primeiro; multi-conta por tipo convive naturalmente.
      acumulo.sort((a, b) => Number(b.id) - Number(a.id))
      setContas(acumulo)
      // Retorna a carga fresca — o retorno OAuth usa esta lista (o closure
      // `contas` do effect está defasado no primeiro render).
      return acumulo
    } catch (erro) {
      setErroCarga(textoDoErro(erro))
      return []
    } finally {
      setCarregando(false)
    }
  }, [bundle, prefixo])

  useEffect(() => {
    void carregar()
  }, [carregar])

  /** Mescla a conta devolvida pelo back (sem segredo) na lista local. */
  const meslarConta = useCallback((atualizada: Partial<ContaRow> & { id: number }) => {
    setContas((atual) =>
      atual.map((c) => (c.id === atualizada.id ? { ...c, ...atualizada } : c)),
    )
  }, [])

  // ---- Nova conta (CRUD genérico: só label/canalTipo/scopes — credencial nunca aqui)

  const criarConta = useCallback(async () => {
    if (!bundle || !modalNova || ocupado !== null) return
    const label = modalNova.label.trim()
    if (label.length === 0) return
    setOcupado("nova")
    setFeedback(null)
    try {
      await bundle.http.request<unknown>(
        "POST",
        `${prefixo}/contas`,
        {
          body: {
            canalTipo: modalNova.canalTipo,
            label,
            ...(modalNova.scopes.trim().length > 0 ? { scopes: modalNova.scopes.trim() } : {}),
          },
          auth: "access",
        },
      )
      setModalNova(null)
      setFeedback({ tipo: "ok", titulo: `Conta "${label}" criada — conecte a credencial para usar.` })
      await carregar()
    } catch (erro) {
      setFeedback({ tipo: "erro", titulo: `Não foi possível criar a conta: ${textoDoErro(erro)}`, })
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregar, modalNova, ocupado, prefixo])

  // ---- Conectar -----------------------------------------------------------
  //
  // Contas `youtube` conectam pelo fluxo OAuth COMPLETO por redirect de
  // página inteira (mobile-first, sem pop-up bloqueável):
  //   1. GET /api/contas/:id/youtube/authorize → { url } de consentimento
  //      (o state CSRF assinado vive no back — o front nunca vê token);
  //   2. `window.location.assign(url)` — o Google redireciona de volta ao
  //      callback público da API, que persiste a credencial cifrada no cofre
  //      e devolve o usuário à /contas com ?oauth=done|error;
  //   3. ao voltar com ?oauth=done a tela refaz o GET /contas e dispara o
  //      teste de conexão da conta para exibir canal vinculado + quota e o
  //      status "conectado (upload + analytics)".
  // Contas `youtube` NÃO têm caminho manual de credencial em lugar nenhum:
  // o único fluxo é OAuth por redirect. O clique em "Conectar com Google"
  // abre um passo-a-passo curto (pt-BR) que gerencia a expectativa da tela
  // do Google e da escolha da conta antes do redirect sair da página.
  // Demais tipos mantêm o dialog de credencial — mesma superfície de API
  // POST /api/contas/:id/conectar.

  const abrirConectar = useCallback((conta: ContaRow) => {
    setFeedback(null)
    setModalConectar({ contaId: conta.id, contaLabel: conta.label, credencial: "" })
  }, [])

  /** OAuth YouTube: resolve a URL de consentimento e sai da página (redirect). */
  const iniciarOAuthYouTube = useCallback(
    async (conta: ContaRow) => {
      if (!bundle || ocupado !== null) return
      setOcupado(`oauth-${String(conta.id)}`)
      setFeedback(null)
      try {
        const resposta = await bundle.http.request<ResultadoAuthorize>(
          "GET",
          `/contas/${String(conta.id)}/youtube/authorize`,
          { auth: "access" },
        )
        const url = typeof resposta?.url === "string" ? resposta.url : ""
        if (!url) {
          setFeedback({ tipo: "erro", titulo: "A API não devolveu a URL de consentimento do Google." })
          return
        }
        // Redirect de página inteira (location, não pop-up): funciona em
        // mobile sem bloqueio; o back registra o retorno em ?oauth=done.
        window.location.assign(url)
      } catch (erro) {
        setFeedback({
          tipo: "erro",
          titulo: `Não foi possível iniciar a conexão com o Google: ${textoDoErro(erro)}`,
        })
      } finally {
        setOcupado(null)
      }
    },
    [bundle, ocupado],
  )

  const confirmarConectar = useCallback(async () => {
    if (!bundle || !modalConectar || ocupado !== null) return
    const { contaId, contaLabel } = modalConectar
    // O valor vive em variável local da chamada; o state do modal é
    // destruído no fechamento (sucesso OU erro), nunca após a resposta.
    const credencial = modalConectar.credencial
    if (credencial.trim().length === 0) return
    setOcupado(`conectar-${String(contaId)}`)
    try {
      const resposta = await bundle.http.request<ResultadoConectar>(
        "POST",
        `/contas/${String(contaId)}/conectar`,
        { body: { credencial }, auth: "access" },
      )
      setModalConectar(null)
      const conta = resposta?.conta
      if (conta && typeof conta.id === "number") meslarConta(conta as Partial<ContaRow> & { id: number })
      setFeedback({
        tipo: "ok",
        titulo: `Conta "${contaLabel}" conectada — credencial cifrada no cofre (ponteiro, nunca aqui).`,
      })
    } catch (erro) {
      // Fecha e descarta o segredo também na falha: resposta chegou, acabou.
      setModalConectar(null)
      setFeedback({ tipo: "erro", titulo: `Conexão falhou: ${textoDoErro(erro)}` })
    } finally {
      setOcupado(null)
    }
  }, [bundle, meslarConta, modalConectar, ocupado])

  // ---- Testar conexão (POST teste-conexao → badge segue a resposta)
  //
  // Resultado detalhado (critério t13): canal vinculado (título/avatar),
  // quota restante e aviso estático; erros expirada/erro trazem o motivo
  // estático do testador. O diagnóstico persistido no back também alimenta
  // canal+quota no cartão após o refetch.

  const testarConexao = useCallback(
    async (conta: ContaRow) => {
      if (!bundle || ocupado !== null) return
      setOcupado(`testar-${String(conta.id)}`)
      setFeedback(null)
      try {
        const resposta = await bundle.http.request<ResultadoTeste>(
          "POST",
          `/contas/${String(conta.id)}/teste-conexao`,
          { auth: "access" },
        )
        meslarConta({
          id: conta.id,
          statusCredencial: resposta.status,
          verificadoEm: resposta.verificadoEm,
        })
        const rotulo = ROTULO_STATUS[resposta.status] ?? resposta.status
        // Diagnóstico público persistido no back (canal+quota, JSON na coluna
        // `scopes`) — atualiza o cartão para exibir canal vinculado/quota sem
        // esperar o próximo refetch. Nenhum token/segredo neste caminho.
        if (resposta.status === "conectada" && conta.canalTipo === "youtube") {
          meslarConta({
            id: conta.id,
            scopes: JSON.stringify({
              verificadoEm: resposta.verificadoEm,
              origem: "teste-conexao-youtube",
              canal: resposta.canal ?? null,
              quota: {
                restante: typeof resposta.quotaRestante === "number" ? resposta.quotaRestante : null,
              },
              aviso: resposta.aviso ?? null,
            }),
          })
        }
        // Linha de detalhe: canal + quota + aviso (tudo dado público do
        // teste — nenhum token/segredo atravessa este caminho).
        const partes: string[] = []
        if (resposta.canal?.titulo) partes.push(`canal "${resposta.canal.titulo}"`)
        if (typeof resposta.quotaRestante === "number") {
          partes.push(`quota restante: ${String(resposta.quotaRestante)}`)
        }
        if (typeof resposta.aviso === "string" && resposta.aviso.length > 0) {
          partes.push(resposta.aviso)
        }
        setFeedback({
          tipo: resposta.status === "conectada" ? "ok" : "info",
          titulo: `Teste de conexão: ${rotulo}${resposta.motivo ? ` — ${resposta.motivo}` : ""}.`,
          ...(partes.length > 0 ? { detalhe: partes.join(" · ") } : {}),
        })
      } catch (erro) {
        setFeedback({ tipo: "erro", titulo: `Teste de conexão falhou: ${textoDoErro(erro)}` })
      } finally {
        setOcupado(null)
      }
    },
    [bundle, meslarConta, ocupado],
  )

  // ---- Desconectar (remove ponteiro/status; cofre mantém a entrada órfã)

  const desconectarConta = useCallback(
    async (conta: ContaRow) => {
      if (!bundle || ocupado !== null) return
      setOcupado(`desconectar-${String(conta.id)}`)
      setFeedback(null)
      try {
        const resposta = await bundle.http.request<ResultadoConectar>(
          "POST",
          `/contas/${String(conta.id)}/desconectar`,
          { auth: "access" },
        )
        if (resposta?.conta && typeof resposta.conta.id === "number") {
          meslarConta(resposta.conta as Partial<ContaRow> & { id: number })
        } else {
          meslarConta({ id: conta.id, statusCredencial: "desconectada", credencialRef: null })
        }
        setFeedback({ tipo: "ok", titulo: `Conta "${conta.label}" desconectada — ponteiro removido.` })
      } catch (erro) {
        setFeedback({ tipo: "erro", titulo: `Desconexão falhou: ${textoDoErro(erro)}` })
      } finally {
        setOcupado(null)
      }
    },
    [bundle, meslarConta, ocupado],
  )

  // Retorno OAuth (?oauth=done): refetch + teste de conexão automático.
  //
  // O callback público da API persiste a credencial cifrada no cofre e devolve
  // o usuário à /contas com ?oauth=done. Aqui a tela refaz o GET /contas e
  // dispara o teste de conexão da(s) conta(s) youtube para exibir canal
  // vinculado + quota e o status "conectado (upload + analytics)".
  // Nenhuma credencial/token trafega neste caminho — só metadados públicos
  // do teste. `processadoRef` garante disparo único por retorno.
  const processadoRef = useRef(false)

  useEffect(() => {
    if (retornoOAuth.valor !== "done" || processadoRef.current) return
    processadoRef.current = true
    if (!bundle || !ehAdmin) return
    // SEM cleanup/cancelamento: o StrictMode (dev) roda o effect 2x — a ref
    // garante disparo único; cancelar o async no cleanup mataria o teste
    // antes de começar (o segundo mount é bloqueado pela ref).
    void (async () => {
      try {
        // A carga fresca vem do RETORNO de carregar() — o closure `contas`
        // está defasado no primeiro render após o redirect OAuth.
        const lista = await carregar()
        // Testa todas as contas youtube conectadas (multi-conta coexiste);
        // a resposta persistida traz canal+quota para o cartão.
        const alvos = lista.filter(
          (c) => c.canalTipo === "youtube" && c.statusCredencial !== "desconectada",
        )
        for (const conta of alvos) {
          await testarConexao(conta)
        }
      } catch {
        // Falha de teste pós-OAuth não derruba a tela: o cartão reflete o que
        // o GET /contas trouxe; o usuário pode "Testar conexão" manualmente.
      }
    })()
    // Deps mínimas de propósito: dispara uma única vez por retorno OAuth
    // (`processadoRef`); ignora mutações de `contas`/`testarConexao` para
    // não re-disparar o teste em loop.
  }, [retornoOAuth.valor, bundle, ehAdmin])

  // ---- Derivados -------------------------------------------------------------

  const podeCriar = useMemo(
    () => ehAdmin && modalNova !== null && modalNova.label.trim().length > 0 && ocupado === null,
    [ehAdmin, modalNova, ocupado],
  )
  const podeConectarDialog = useMemo(
    () => modalConectar !== null && modalConectar.credencial.trim().length > 0 && ocupado === null,
    [modalConectar, ocupado],
  )

  /** O dialog de conexão alvo é youtube? Decide qual dos dois modais abre —
   * YouTube → passo-a-passo OAuth exclusivo; demais tipos → credencial. */
  const ehYoutubeDaConta = useCallback(
    (contaId: number): boolean => contas.find((c) => c.id === contaId)?.canalTipo === "youtube",
    [contas],
  )

  // ---- Render ----------------------------------------------------------------

  return (
    <Box
      data-testid="tela-contas"
      sx={{
        maxWidth: 680,
        mx: "auto",
        px: 1.5,
        pb: 6,
        width: "100%",
        boxSizing: "border-box",
        overflowX: "hidden",
      }}
    >
      <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1} sx={{ mb: 0.5 }}>
        <Typography variant="h6" sx={{ fontWeight: 700 }}>
          Contas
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
            onClick={() => {
              setFeedback(null)
              setModalNova({ canalTipo: "youtube", label: "", scopes: "" })
            }}
            disabled={!ehAdmin || carregando || ocupado !== null}
            data-testid="botao-nova-conta"
            sx={{ minHeight: 44 }}
          >
            Nova conta
          </Button>
        </Stack>
      </Stack>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 1.5 }}>
        Contas externas de publicação — várias por tipo. A credencial é cifrada no cofre no momento
        da conexão: ela nunca aparece nesta tela nem fica guardada depois da resposta.
      </Typography>

      {!ehAdmin ? (
        <Alert severity="info" sx={{ mb: 1.5 }} data-testid="aviso-somente-leitura">
          Somente admin conecta, testa ou desconecta credenciais. Você está em modo leitura.
        </Alert>
      ) : null}

      {erroCarga ? (
        <Alert severity="error" sx={{ mb: 1.5 }} data-testid="erro-carga">
          {erroCarga}
        </Alert>
      ) : null}

      {retornoOAuth.valor === "done" && retornoOAuth.limpo ? (
        <Alert severity="success" sx={{ mb: 1.5 }} data-testid="banner-oauth-done">
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            Conexão com o Google concluída — verificando canal, escopos e quota…
          </Typography>
        </Alert>
      ) : retornoOAuth.valor === "error" && retornoOAuth.limpo ? (
        <Alert severity="error" sx={{ mb: 1.5 }} data-testid="banner-oauth-error">
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            A conexão com o Google não foi concluída. Tente reconectar — nada foi
            gravado no cofre.
          </Typography>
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
          {feedback.detalhe ? (
            <Typography variant="caption" color="text.secondary" display="block" data-testid="feedback-detalhe">
              {feedback.detalhe}
            </Typography>
          ) : null}
        </Alert>
      ) : null}

      {carregando ? (
        <Box data-testid="carregando" sx={{ display: "grid", placeItems: "center", py: 6 }}>
          <CircularProgress size={28} />
        </Box>
      ) : contas.length === 0 ? (
        <Paper variant="outlined" data-testid="vazio-contas" sx={{ p: 3, textAlign: "center" }}>
          <Typography variant="body1" sx={{ fontWeight: 600 }}>
            Nenhuma conta cadastrada
          </Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            Crie a primeira conta em "Nova conta" e depois conecte a credencial (só o ponteiro vive
            na tabela; o segredo vai para o cofre).
          </Typography>
        </Paper>
      ) : (
        <Stack spacing={1.5}>
          {contas.map((conta) => (
            <CartaoConta
              key={String(conta.id)}
              conta={conta}
              ehAdmin={ehAdmin}
              ocupado={ocupado !== null}
              onConectar={abrirConectar}
              onTestar={(c) => void testarConexao(c)}
              onDesconectar={(c) => void desconectarConta(c)}
            />
          ))}
        </Stack>
      )}

      {/* Modal: Nova conta — SOMENTE label/canalTipo/scopes (CRUD genérico). */}
      <Dialog open={modalNova !== null} onClose={() => setModalNova(null)} maxWidth="sm" fullWidth>
        <DialogTitle>Nova conta</DialogTitle>
        <DialogContent>
          {modalNova && (
            <Stack spacing={2} sx={{ mt: 0.5 }}>
              <Box>
                <Typography variant="body2" fontWeight={700} sx={{ mb: 0.5 }}>
                  Tipo de canal
                </Typography>
                <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 0.75 }} data-testid="seletor-tipo">
                  {TIPOS_CONTA.map((tipo) => {
                    const ativo = modalNova.canalTipo === tipo.value
                    return (
                      <Chip
                        key={tipo.value}
                        label={tipo.label}
                        color={ativo ? "primary" : "default"}
                        variant={ativo ? "filled" : "outlined"}
                        onClick={() => setModalNova((n) => (n ? { ...n, canalTipo: tipo.value } : n))}
                        data-testid={`chip-tipo-${tipo.value}`}
                      />
                    )
                  })}
                </Stack>
              </Box>
              <TextField
                label="Rótulo"
                value={modalNova.label}
                onChange={(e) => setModalNova((n) => (n ? { ...n, label: e.target.value } : n))}
                size="small"
                fullWidth
                placeholder="Rótulo da conta"
                slotProps={{ htmlInput: { "data-testid": "input-nova-label" } }}
              />
              <TextField
                label="Escopos"
                value={modalNova.scopes}
                onChange={(e) => setModalNova((n) => (n ? { ...n, scopes: e.target.value } : n))}
                size="small"
                fullWidth
                placeholder="Escopos (opcional)"
                helperText="Opcional — escopos OAuth aprovados"
                slotProps={{ htmlInput: { "data-testid": "input-nova-scopes" } }}
              />
              <Typography variant="caption" color="text.secondary">
                A credencial NÃO entra por aqui: ela é informada só no fluxo "Conectar" e vai direto
                para o cofre.
              </Typography>
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalNova(null)} data-testid="botao-cancelar-nova">
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void criarConta()}
            disabled={!podeCriar}
            data-testid="botao-confirmar-nova"
          >
            {ocupado === "nova" ? "Criando…" : "Criar"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Modal: Conectar (não-youtube — única superfície com campo de
          credencial). Contas YouTube nunca abrem este dialog: conectam por
          OAuth exclusivo. Campos ÚNICOS de credencial, enviados só no POST. */}
      <Dialog
        open={modalConectar !== null && !ehYoutubeDaConta(modalConectar.contaId)}
        onClose={() => setModalConectar(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>Conectar credencial</DialogTitle>
        <DialogContent>
          {modalConectar && (
            <Stack spacing={1.5} sx={{ mt: 0.5 }}>
              <Typography variant="body2" color="text.secondary" data-testid="conectar-alvo">
                Conta: {modalConectar.contaLabel}
              </Typography>
              <TextField
                label="Credencial"
                type="password"
                value={modalConectar.credencial}
                onChange={(e) =>
                  setModalConectar((m) => (m ? { ...m, credencial: e.target.value } : m))
                }
                size="small"
                fullWidth
                autoComplete="off"
                placeholder="Cole a credencial uma única vez"
                helperText="Enviada uma única vez, cifrada no cofre. Nada fica na tela depois da resposta."
                slotProps={{ htmlInput: { "data-testid": "input-credencial" } }}
              />
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalConectar(null)} data-testid="botao-cancelar-conectar">
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void confirmarConectar()}
            disabled={!podeConectarDialog}
            data-testid="botao-confirmar-conectar"
          >
            {ocupado !== null && ocupado.startsWith("conectar-") ? "Conectando…" : "Conectar"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Modal: passo-a-passo DO ÚNICO fluxo das contas YouTube — OAuth por
          redirect de página. Sem caminho alternativo: não existe campo nem
          botão de credencial manual para YouTube em lugar nenhum. O texto
          gerencia a expectativa ANTES de sair do painel: tela do Google +
          escolha da conta que deseja conectar. */}
      <Dialog
        open={modalConectar !== null && ehYoutubeDaConta(modalConectar.contaId)}
        onClose={() => setModalConectar(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>Conectar conta YouTube com o Google</DialogTitle>
        <DialogContent>
          {modalConectar && (
            <Stack spacing={1.5} sx={{ mt: 0.5 }}>
              <Typography variant="body2" color="text.secondary">
                Conta: {modalConectar.contaLabel}
              </Typography>
              <Alert severity="info" data-testid="aviso-fluxo-youtube">
                Canal YouTube conecta exclusivamente pelo Google; não digitamos sua senha aqui.
              </Alert>
              {/* Passo-a-passo curto (pt-BR) exibido antes do redirect — sem ele,
                  a saída repentina para accounts.google.com era confundida com
                  o processo "confuso" relatado na tela de Contas. */}
              <Stack component="ol" spacing={0.5} sx={{ pl: 2.5 }} data-testid="passos-conexao-google">
                <Typography variant="body2">1. Você será levado ao Google.</Typography>
                <Typography variant="body2">2. Faça login na conta que deseja conectar e autorize os acessos.</Typography>
                <Typography variant="body2">3. Voltaremos automaticamente para esta lista, já conectado(a).</Typography>
              </Stack>
              <Button
                variant="contained"
                startIcon={<LinkRoundedIcon />}
                disabled={ocupado !== null}
                onClick={() => {
                  const conta = contas.find((c) => c.id === modalConectar.contaId)
                  if (conta) void iniciarOAuthYouTube(conta)
                }}
                data-testid="botao-conectar-google"
                sx={{ minHeight: 44 }}
              >
                {ocupado !== null && ocupado.startsWith("oauth-") ? "Abrindo Google…" : "Continuar para o Google"}
              </Button>
              <Typography variant="caption" color="text.secondary">
                Redirect de página inteira — funciona no celular sem pop-up bloqueado.
                A conexão fica cifrada no cofre; nenhuma senha sua passa por esta tela.
              </Typography>
            </Stack>
          )}
        </DialogContent>
      </Dialog>

      <Divider sx={{ my: 2 }} />
      <Typography variant="caption" color="text.secondary" data-testid="rodape-regras">
        Segredo só via cofre (ponteiro) · contas YouTube conectam exclusivamente pelo
        Google (OAuth, redirect, sem campo de credencial) · demais tipos aceitam
        credencial única enviada ao cofre · expiração atualiza
        statusCredencial+verificadoEm · publicação automática é a fase seguinte
        (UC-05).
      </Typography>
    </Box>
  )
}

export default ContasScreen
