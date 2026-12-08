/**
 * DashboardScreen — tela raiz do Marketing Global (macro #11, subtarefa 5).
 *
 * Visão operacional coerente com o banco: cada bloco lê a MESMA fonte das
 * decisões do sistema, sem conta local —
 *  - Jobs ativos .......... CRUD `jobs` do escopo (status fila | gerando);
 *  - Aguardando aprovação . CRUD `pecas` (status pronta | em_revisao), com
 *    link funcional ao kanban `/producao` (a aprovação em si é do kanban —
 *    FR-03.3; aprovação em LOTE é da tarefa t6 e não existe aqui);
 *  - Agenda da semana ..... CRUD `pecas` (status agendada) + `publicacoes`
 *    (data `agendadoPara`) + `canais` (nome) — SOMENTE LEITURA; reagendar é
 *    da agenda (t7, não entregue);
 *  - Gasto semanal ........ `GET /geracao/orcamento` — mesma fonte do
 *    guard-rail UC-09 (semana ISO, gasto = SUM custo_real da janela). O
 *    percentual e o alerta de 80% vêm PRONTOS no payload e são apenas
 *    reproduzidos; nada é recalculado no cliente.
 *  - Contatos gerados ..... `GET /analytics/resumo` (REQ-F-030) — a MESMA
 *    fonte do ranking e do export CSV; total canônico e contatos 7d vêm
 *    prontos no payload, sem contagem paralela no cliente.
 *
 * Empty states são
 * honestos: sem registros o bloco diz que não há, sem zeros inventados; erro
 * de uma fonte não derruba os demais blocos. Sem polling: botão "Atualizar"
 * (mesmo padrão do kanban). UI: `@biblioteca-global/ui` + MUI apenas.
 */
import { useCallback, useEffect, useState } from "react"
import type { ReactNode } from "react"
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  LinearProgress,
  Paper,
  Stack,
  Typography,
} from "@mui/material"
import LaunchRoundedIcon from "@mui/icons-material/LaunchRounded"
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded"
import type { CustomScreenComponent } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-dashboard"

/** Fallback de prefixo CRUD (o slug real vem da sessão autenticada). */
const SLUG = "marketingglobal"

/** Mesma janela de leitura do kanban: pageSize 100, até 10 páginas. */
const PAGINA_TAM = 100
const PAGINAS_MAX = 10

/** Máximo de linhas listadas por bloco (o número do topo é o total real). */
const LINHAS_BLOCO = 8

// ============================================================================
// Tipos das linhas (camelCase do CRUD genérico — espelho do schema.ts)
// ============================================================================

interface JobRow {
  id: number
  briefId: number | null
  tipo: string | null
  status: string | null
  rev: number | null
  attempt: number | null
  custoEstimadoCentavos: number | null
  custoRealCentavos: number | null
}

interface PecaRow {
  id: number
  rev: number
  formato: string
  status: string
  canalId: number | null
}

interface PublicacaoRow {
  id: number
  pecaId: number
  canalId: number
  agendadoPara: string | null
  status: string | null
}

interface CanalRow {
  id: number
  tipo: string
  nome: string
}

/** Resposta de `GET /analytics/resumo` (ResumoAnalytics do back, REQ-F-030). */
interface ResumoAnalytics {
  pecas: number
  publicacoes: number
  views: number
  curtidas: number
  comentarios: number
  cliques: number
  /** Total canônico de contatos (`publicacoes.contatos` — shortlink + manual). */
  contatos: number
  /** Contatos registrados na janela móvel de 7 dias (FR-07.2). */
  contatos7d: number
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
  origemLimite: string
}

interface Paginacao<T> {
  items?: T[]
  total?: number
}

// ============================================================================
// Helpers puros de exibição (mesmo padrão do kanban — sem recriar conta)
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

/** Data/hora vinda do banco em pt-BR legível; string crua se não parseável. */
function formatarDataHora(valor: string | null | undefined): string | null {
  if (typeof valor !== "string" || valor.length === 0) return null
  const ms = Date.parse(valor.includes("T") ? valor : `${valor.replace(" ", "T")}Z`)
  if (!Number.isFinite(ms)) return valor
  return new Date(ms).toLocaleString("pt-BR")
}

function textoDoErro(erro: unknown): string {
  if (erro && typeof erro === "object") {
    const e = erro as { message?: unknown; status?: number }
    if (typeof e.message === "string" && e.message.length > 0) return e.message
    if (typeof e.status === "number") return `API respondeu ${e.status}.`
  }
  if (typeof erro === "string" && erro.length > 0) return erro
  return "Erro inesperado ao falar com a API."
}

/** Rótulo dos estados ativos de job (enums `jobs.status` do schema.ts). */
const ROTULO_JOB_ATIVO: Record<string, string> = {
  fila: "Na fila",
  gerando: "Rodando",
}

// ============================================================================
// Bloco genérico (título + corpo) — paridade visual entre os blocos
// ============================================================================

function Bloco(props: {
  testid: string
  titulo: string
  legenda?: ReactNode
  children: ReactNode
}): ReactNode {
  const { testid, titulo, legenda, children } = props
  return (
    <Paper
      variant="outlined"
      data-testid={`bloco-${testid}`}
      sx={{ p: 2, height: "100%", display: "flex", flexDirection: "column", gap: 1.25 }}
    >
      <Typography variant="subtitle1" fontWeight={800}>
        {titulo}
      </Typography>
      <Box sx={{ flex: 1, minHeight: 0 }}>{children}</Box>
      {legenda ? (
        <Typography variant="caption" color="text.secondary" data-testid={`legenda-${testid}`}>
          {legenda}
        </Typography>
      ) : null}
    </Paper>
  )
}

// ============================================================================
// TELA
// ============================================================================

const DashboardScreen: CustomScreenComponent = function DashboardScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`

  const [jobs, setJobs] = useState<JobRow[]>([])
  const [pecas, setPecas] = useState<PecaRow[]>([])
  const [publicacoes, setPublicacoes] = useState<PublicacaoRow[]>([])
  const [canais, setCanais] = useState<Record<number, string>>({})
  const [orcamento, setOrcamento] = useState<SituacaoOrcamento | null>(null)
  const [resumo, setResumo] = useState<ResumoAnalytics | null>(null)
  // Erro por fonte: a falha de uma não esconde as demais (empty honesto).
  const [erros, setErros] = useState<{ lista?: string; orcamento?: string; resumo?: string }>({})
  const [carregando, setCarregando] = useState(true)

  // ---- Carga (CRUD genérico do escopo + GET /geracao/orcamento) ------------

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
      setErros({
        lista: "Sessão indisponível — faça login para ver o dashboard.",
        orcamento: "Sessão indisponível.",
        resumo: "Sessão indisponível.",
      })
      return
    }
    setCarregando(true)
    const [rJobs, rPecas, rPublicacoes, rCanais, rOrcamento, rResumo] = await Promise.allSettled([
      listar<JobRow>("jobs"),
      listar<PecaRow>("pecas"),
      listar<PublicacaoRow>("publicacoes"),
      listar<CanalRow>("canais"),
      bundle.http.request<SituacaoOrcamento>("GET", "/geracao/orcamento", { auth: "access" }),
      bundle.http.request<ResumoAnalytics>("GET", "/analytics/resumo", { auth: "access" }),
    ])
    const novosErros: { lista?: string; orcamento?: string; resumo?: string } = {}
    if (rJobs.status === "fulfilled") setJobs(rJobs.value)
    if (rPecas.status === "fulfilled") setPecas(rPecas.value)
    if (rPublicacoes.status === "fulfilled") setPublicacoes(rPublicacoes.value)
    if (rCanais.status === "fulfilled") {
      setCanais(Object.fromEntries(rCanais.value.map((c) => [Number(c.id), c.nome])))
    }
    if (rOrcamento.status === "fulfilled") setOrcamento(rOrcamento.value)
    // Só se fala em "lista" se TODAS as fontes CRUD falharam (parcial = ok).
    const fontesLista = [rJobs, rPecas, rPublicacoes, rCanais]
    if (fontesLista.every((r) => r.status === "rejected")) {
      novosErros.lista = textoDoErro(
        (fontesLista.find((r) => r.status === "rejected") as PromiseRejectedResult).reason,
      )
    }
    if (rOrcamento.status === "rejected") {
      novosErros.orcamento = textoDoErro(rOrcamento.reason)
    }
    if (rResumo.status === "fulfilled") setResumo(rResumo.value)
    if (rResumo.status === "rejected") {
      novosErros.resumo = textoDoErro(rResumo.reason)
    }
    setErros(novosErros)
    setCarregando(false)
  }, [bundle, listar])

  useEffect(() => {
    void carregar()
  }, [carregar])

  // ---- Derivações de leitura (seleção de linhas, nunca aritmética) ---------

  const jobsAtivos = jobs.filter((j) => j.status === "fila" || j.status === "gerando")
  const prontas = pecas.filter((p) => p.status === "pronta").length
  const emRevisao = pecas.filter((p) => p.status === "em_revisao").length
  const pecasAgendadas = pecas.filter((p) => p.status === "agendada")

  /**
   * Link funcional ao kanban: evento `bg:navigate` consumido pelo shell
   * GeradorSistema (mesmo contrato do sino de notificações). O campo extra
   * `status` documenta o filtro pretendido para quando o kanban consumir
   * query de coluna — hoje o board já abre nas colunas `pronta`/`em_revisao`.
   */
  const irParaKanban = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent("bg:navigate", {
        detail: { path: "producao", status: "pronta,em_revisao" },
      }),
    )
  }, [])

  // ============================================================================
  // Render
  // ============================================================================

  return (
    <Box sx={{ p: { xs: 1.5, md: 2 }, maxWidth: 1280, mx: "auto" }} data-testid="dashboard-screen">
      <Stack direction="row" alignItems="center" spacing={1.5} sx={{ mb: 2, flexWrap: "wrap" }}>
        <Typography variant="h5" fontWeight={900}>
          Dashboard
        </Typography>
        {carregando ? (
          <CircularProgress size={20} data-testid="loading-spinner" />
        ) : (
          <Chip size="small" variant="outlined" label="lido do banco nesta abertura" />
        )}
        <Box sx={{ flex: 1 }} />
        <Button
          size="small"
          startIcon={carregando ? <CircularProgress size={14} /> : <RefreshRoundedIcon />}
          onClick={() => void carregar()}
          disabled={carregando}
          data-testid="botao-atualizar"
        >
          Atualizar
        </Button>
      </Stack>

      {erros.lista ? (
        <Alert severity="error" sx={{ mb: 2 }} data-testid="erro-lista">
          Dados de produção indisponíveis: {erros.lista}
        </Alert>
      ) : null}

      <Stack spacing={2} sx={{ flexDirection: { xs: "column", md: "row" }, flexWrap: { xs: "nowrap", md: "wrap" } }}>
        {/* ------------------------------------------------------------ */}
        {/* BLOCO 1 — Jobs ativos (CRUD jobs: fila | gerando)            */}
        {/* ------------------------------------------------------------ */}
        <Box sx={{ flex: { md: "1 1 340px" }, minWidth: 0 }}>
          <Bloco
            testid="jobs-ativos"
            titulo="Jobs ativos"
            legenda="Fila e execução do orquestrador — progresso completo no kanban /producao."
          >
            <Typography variant="h4" fontWeight={900} data-testid="contagem-jobs-ativos">
              {jobsAtivos.length}
            </Typography>
            {jobsAtivos.length === 0 ? (
              <Typography variant="body2" color="text.secondary" data-testid="vazio-jobs-ativos">
                Nenhum job ativo agora (nada em fila, nada rodando).
              </Typography>
            ) : (
              <Stack spacing={0.75} data-testid="lista-jobs-ativos">
                {jobsAtivos.slice(0, LINHAS_BLOCO).map((job) => (
                  <Stack
                    key={job.id}
                    direction="row"
                    spacing={1}
                    alignItems="center"
                    data-testid={`job-ativo-${job.id}`}
                    sx={{ fontSize: 14 }}
                  >
                    <Chip
                      size="small"
                      color={job.status === "gerando" ? "primary" : "default"}
                      label={ROTULO_JOB_ATIVO[job.status ?? ""] ?? job.status}
                    />
                    <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0 }}>
                      {job.tipo ?? "sem tipo"} · job {job.id}
                      {job.briefId != null ? ` · brief ${job.briefId}` : ""}
                      {job.rev != null ? ` · rev ${job.rev}` : ""}
                    </Typography>
                    <Typography variant="body2" color="text.secondary" data-testid={`job-custo-${job.id}`}>
                      {moedaBRL(job.custoRealCentavos ?? job.custoEstimadoCentavos) ?? "—"}
                    </Typography>
                  </Stack>
                ))}
                {jobsAtivos.length > LINHAS_BLOCO ? (
                  <Typography variant="caption" color="text.secondary">
                    +{jobsAtivos.length - LINHAS_BLOCO} na fila — ver kanban.
                  </Typography>
                ) : null}
              </Stack>
            )}
          </Bloco>
        </Box>

        {/* ------------------------------------------------------------ */}
        {/* BLOCO 2 — Aguardando aprovação (pronta + em_revisao)          */}
        {/* ------------------------------------------------------------ */}
        <Box sx={{ flex: { md: "1 1 340px" }, minWidth: 0 }}>
          <Bloco
            testid="aprovacao"
            titulo="Aguardando aprovação"
            legenda="Aprovação e recusa acontecem no kanban /producao; aprovação em lote é da tarefa t6 (ainda não existe)."
          >
            <Typography variant="h4" fontWeight={900} data-testid="contagem-aprovacao">
              {prontas + emRevisao}
            </Typography>
            {prontas + emRevisao === 0 ? (
              <Typography variant="body2" color="text.secondary" data-testid="vazio-aprovacao">
                Nenhuma peça aguardando aprovação.
              </Typography>
            ) : (
              <Stack spacing={1}>
                <Typography variant="body2" data-testid="detalhe-aprovacao">
                  {prontas} pronta{prontas === 1 ? "" : "s"} · {emRevisao} em revisão
                </Typography>
                <Button
                  size="small"
                  variant="contained"
                  endIcon={<LaunchRoundedIcon />}
                  onClick={irParaKanban}
                  data-testid="link-kanban-aprovacao"
                >
                  Revisar no kanban
                </Button>
              </Stack>
            )}
          </Bloco>
        </Box>
      </Stack>

      <Stack spacing={2} sx={{ mt: 2, flexDirection: { xs: "column", md: "row" }, flexWrap: { xs: "nowrap", md: "wrap" } }}>
        {/* ------------------------------------------------------------ */}
        {/* BLOCO 3 — Agenda da semana (peças agendada, somente leitura)  */}
        {/* ------------------------------------------------------------ */}
        <Box sx={{ flex: { md: "1 1 340px" }, minWidth: 0 }}>
          <Bloco
            testid="agenda"
            titulo="Agenda da semana"
            legenda="Somente leitura: reagendamento e publicação são da agenda (tarefa t7 — ainda não existe)."
          >
            {pecasAgendadas.length === 0 ? (
              <Typography variant="body2" color="text.secondary" data-testid="vazio-agenda">
                Nenhuma peça agendada.
              </Typography>
            ) : (
              <Stack spacing={0.75} data-testid="lista-agenda">
                {pecasAgendadas.slice(0, LINHAS_BLOCO).map((peca) => {
                  const pub = publicacoes.find(
                    (p) => p.pecaId === peca.id && p.status === "agendada",
                  )
                  const canalId = pub?.canalId ?? peca.canalId
                  const canal = canalId != null ? canais[canalId] : undefined
                  const data = formatarDataHora(pub?.agendadoPara)
                  return (
                    <Stack
                      key={peca.id}
                      direction="row"
                      spacing={1}
                      alignItems="center"
                      data-testid={`agenda-item-${peca.id}`}
                      sx={{ fontSize: 14 }}
                    >
                      <Chip size="small" color="info" label={data ?? "sem data"} />
                      <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0 }}>
                        Peça {peca.id} · rev {peca.rev} · {peca.formato}
                      </Typography>
                      <Typography variant="body2" color="text.secondary">
                        {canal ?? (canalId != null ? `canal #${canalId}` : "sem canal")}
                      </Typography>
                    </Stack>
                  )
                })}
                {pecasAgendadas.length > LINHAS_BLOCO ? (
                  <Typography variant="caption" color="text.secondary">
                    +{pecasAgendadas.length - LINHAS_BLOCO} agendadas — ver kanban (coluna Agendada).
                  </Typography>
                ) : null}
              </Stack>
            )}
          </Bloco>
        </Box>

        {/* ------------------------------------------------------------ */}
        {/* BLOCO 4 — Gasto semanal (GET /geracao/orcamento — UC-09)      */}
        {/* ------------------------------------------------------------ */}
        <Box sx={{ flex: { md: "1 1 340px" }, minWidth: 0 }}>
          <Bloco
            testid="gasto"
            titulo="Gasto semanal"
            legenda="Fonte: GET /geracao/orcamento — a mesma do guard-rail UC-09; nada é recalculado aqui."
          >
            {erros.orcamento ? (
              <Alert severity="warning" data-testid="erro-orcamento">
                Orçamento indisponível: {erros.orcamento}
              </Alert>
            ) : !orcamento ? (
              <Typography variant="body2" color="text.secondary" data-testid="vazio-orcamento">
                Sem situação de orçamento retornada pela API.
              </Typography>
            ) : (
              <Stack spacing={1}>
                <Stack direction="row" spacing={1} alignItems="baseline">
                  <Typography variant="h4" fontWeight={900} data-testid="valor-gasto">
                    {moedaBRL(orcamento.gastoCentavos) ?? "—"}
                  </Typography>
                  <Typography variant="body2" color="text.secondary" data-testid="valor-limite">
                    {orcamento.semLimite || orcamento.limiteCentavos == null
                      ? "sem limite definido"
                      : `de ${moedaBRL(orcamento.limiteCentavos)}`}
                  </Typography>
                  <Chip
                    size="small"
                    variant="outlined"
                    label={orcamento.semanaIso}
                    data-testid="semana-iso"
                  />
                </Stack>
                {orcamento.percentual != null ? (
                  <Box>
                    <LinearProgress
                      variant="determinate"
                      value={Math.min(100, orcamento.percentual)}
                      color={orcamento.esgotado ? "error" : orcamento.alerta80 ? "warning" : "primary"}
                      data-testid="barra-percentual"
                    />
                    <Typography variant="caption" color="text.secondary" data-testid="valor-percentual">
                      {orcamento.percentual}% do limite da semana (payload)
                    </Typography>
                  </Box>
                ) : (
                  <Typography variant="caption" color="text.secondary">
                    Sem percentual (limite não definido na origem: {orcamento.origemLimite}).
                  </Typography>
                )}
                {orcamento.alerta80 ? (
                  <Alert severity="warning" data-testid="alerta-80">
                    Alerta de 80% do orçamento semanal atingido (guard-rail UC-09).
                  </Alert>
                ) : null}
                {orcamento.esgotado ? (
                  <Alert severity="error" data-testid="alerta-esgotado">
                    Orçamento da semana esgotado — geração bloqueada até confirmação do Admin.
                  </Alert>
                ) : null}
                {orcamento.estouroPrevisto && !orcamento.esgotado ? (
                  <Alert severity="info" data-testid="alerta-estouro-previsto">
                    Próxima geração estoura o limite previsto da semana.
                  </Alert>
                ) : null}
                <Divider />
                <Typography variant="caption" color="text.secondary">
                  Limite efetivo: origem {orcamento.origemLimite}. Previsto em avaliação:{" "}
                  {moedaBRL(orcamento.previstoCentavos) ?? "—"}.
                </Typography>
              </Stack>
            )}
          </Bloco>
        </Box>

        {/* ------------------------------------------------------------ */}
        {/* BLOCO 5 — Contatos gerados (GET /analytics/resumo — REQ-F-030) */}
        {/* ------------------------------------------------------------ */}
        <Box sx={{ flex: { md: "1 1 340px" }, minWidth: 0 }}>
          <Bloco
            testid="contatos"
            titulo="Contatos gerados"
            legenda="Fonte: GET /analytics/resumo — a mesma do ranking e do export CSV; nada é contado aqui."
          >
            {erros.resumo ? (
              <Alert severity="warning" data-testid="erro-resumo">
                Analytics indisponível: {erros.resumo}
              </Alert>
            ) : !resumo ? (
              <Typography variant="body2" color="text.secondary" data-testid="vazio-contatos">
                Sem resumo de analytics retornado pela API.
              </Typography>
            ) : (
              <Stack spacing={1}>
                <Stack direction="row" spacing={1} alignItems="baseline">
                  <Typography variant="h4" fontWeight={900} data-testid="total-contatos">
                    {resumo.contatos}
                  </Typography>
                  <Typography variant="body2" color="text.secondary">
                    contato{resumo.contatos === 1 ? "" : "s"} no total
                  </Typography>
                </Stack>
                <Chip
                  size="small"
                  variant="outlined"
                  color="primary"
                  label={`${resumo.contatos7d} nos últimos 7 dias`}
                  data-testid="contatos-7d"
                />
                <Divider />
                <Typography variant="caption" color="text.secondary">
                  Soma canônica da API: cliques do shortlink UTM + ingestão manual
                  (mesma fonte do ranking — sem contagem paralela).
                </Typography>
              </Stack>
            )}
          </Bloco>
        </Box>
      </Stack>
    </Box>
  )
}

export default DashboardScreen
