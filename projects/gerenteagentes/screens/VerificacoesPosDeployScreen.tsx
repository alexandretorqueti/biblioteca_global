import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react"
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  MenuItem,
  Paper,
  Snackbar,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TablePagination,
  TableRow,
  TextField,
  Typography,
} from "@mui/material"
import { SearchRounded } from "@mui/icons-material"
import { useApi } from "../../../apps/web/src/hooks/useApi"

export const componentId = "gerenteagentes-verificacoes-pos-deploy"

type Row = Record<string, unknown>
type Api = {
  http: {
    request: <T>(method: string, path: string, options?: {
      auth?: "access"
      query?: Record<string, string | number | boolean | undefined>
      body?: unknown
    }) => Promise<T>
  }
}

type Finding = { taskId: string; severity: string; description: string; evidence: string }
type Verdict = {
  status?: unknown
  findings?: Finding[]
  raw?: unknown
  parseable?: unknown
  healedNote?: unknown
}
type TarefaLote = { id?: unknown; external_id?: unknown; titulo?: unknown }
/**
 * Tarefa corretiva criada pelo Monitor para um lote incongruente
 * (`tarefasCorretivas` do detalhe — campo ADITIVO da API, sempre presente;
 * ausente em payloads antigos em voo durante deploy → tolerado).
 */
type TarefaCorretiva = { id?: unknown; external_id?: unknown; titulo?: unknown }
/**
 * Motivo estruturado da verificação (task-p2-1380, subtarefa 1) — campo
 * ADITIVO do detalhe, presente apenas para status failed/inconclusive.
 * Nenhuma fonte persistida ⇒ `null` (a UI mostra fallback explícito).
 */
type MotivoVerificacao = {
  codigo?: unknown
  descricao?: unknown
  fonte?: unknown
  detalhes?: Record<string, unknown> | null
}
type VerificacaoLista = {
  id?: unknown
  batch_id?: unknown
  status?: unknown
  retry_count?: unknown
  created_at?: unknown
  updated_at?: unknown
  batch_status?: unknown
  tarefas?: TarefaLote[]
  /**
   * Consistência PROPAGADA pela cadeia de correções (tarefa
   * revisão-da-incongruente, subtarefa 3) — campo ADITIVO da API. Presente
   * quando a tarefa-origem desta verificação recebeu CONSISTENTE propagado de
   * uma corretiva; `null`/ausente = estado antigo. NUNCA substitui `status`.
   */
  consistenciaPropagada?: ConsistenciaPropagada | null
  // Observabilidade do protocolo de claim com lease/sessão-por-intenção
  // (tarefa posdeploy-claim-lease-resiliencia-1, subtarefa 5). Campos
  // OPCIONAIS: contratos antigos/linhas históricas continuam válidos.
  monitor_session_key?: unknown
  session_key_expected?: unknown
  claim_execution_id?: unknown
  intent_lease_expires_at?: unknown
  lease_expires_at?: unknown
  lease_active?: unknown
}
type VerificacaoDetalhe = VerificacaoLista & {
  verdict?: Verdict | null
  verdictParseError?: unknown
  manual?: unknown
  consoleSession?: unknown
  mission?: unknown
  tarefasCorretivas?: TarefaCorretiva[] | null
  base_branch?: unknown
  expected_commit?: unknown
  batch_started_at?: unknown
  batch_finished_at?: unknown
  motivo?: MotivoVerificacao | null
}

/**
 * Estado propagado (subtarefa 3): `por` = external_id da corretiva que
 * resolveu a origem; `em` = batch_id da verificação que propagou; `cadeia` =
 * ids das tarefas percorridas.
 */
type ConsistenciaPropagada = {
  por?: unknown
  em?: unknown
  cadeia?: unknown
}
type ListaResult = { items?: VerificacaoLista[]; total?: number; page?: number; pageSize?: number }

type Filtros = { status: string; tarefa: string; de: string; ate: string }
const filtrosVazios: Filtros = { status: "", tarefa: "", de: "", ate: "" }

const paginaInicial = 1
const tamanhoPaginaInicial = 20

/**
 * Auto-refresh da lista (task-p2-1385, subtarefa 2): com pelo menos uma linha
 * 'pending'/'running' a tela recarrega sozinha a cada 20s, para o status
 * 'Em execução' aparecer sem reload manual. Quando tudo é terminal, ninguém
 * consulta a API periodicamente.
 */
export const POLLING_POS_DEPLOY_MS = 20_000

/** Status transitórios que justificam continuar o polling. */
const STATUS_TRANSITORIOS = ["pending", "running"]

function temStatusTransitorio(lista: VerificacaoLista[]): boolean {
  return lista.some(item => STATUS_TRANSITORIOS.includes(String(item.status ?? "")))
}

/** Janela da retomada level-triggered (PostDeployVerifier: 48h do fim do lote). */
export const JANELA_RETOMADA_HORAS = 48

/**
 * Limite padrão do badge 'sem sessão': TTL da LEASE DE INTENÇÃO do claim
 * pós-deploy (env MOTOR_POSTDEPLOY_LEASE_TTL_SECONDS, default 120s = 2 min).
 * Processo morto entre o claim e a criação da sessão deixa a linha 'running'
 * sem monitor_session_key — o badge denuncia o órfão assim que a lease vence.
 */
export const SESSAO_AUSENTE_LIMITE_MIN_PADRAO = 2

/** ENUM REAL de motor_postdeploy_verifications.status (migrations 0082 + 0138 + 0143 'stale' + 0151 'awaiting_human'). */
const STATUS_OPCOES = ["pending", "running", "consistent", "incongruent", "inconclusive", "failed", "stale", "awaiting_human"] as const
type StatusVerificacao = (typeof STATUS_OPCOES)[number]

const ROTULO_STATUS: Record<StatusVerificacao, string> = {
  pending: "Pendente",
  running: "Em execução",
  consistent: "Consistente",
  incongruent: "Incongruente",
  inconclusive: "Inconclusivo",
  failed: "Falhou",
  stale: "Travada",
  awaiting_human: "Aguardando humano",
}

const COR_STATUS: Record<StatusVerificacao, "default" | "info" | "success" | "error" | "warning"> = {
  pending: "default",
  running: "info",
  consistent: "success",
  incongruent: "error",
  inconclusive: "warning",
  failed: "error",
  stale: "warning",
  awaiting_human: "warning",
}

const ROTULO_SEVERITY: Record<string, string> = { high: "alta", medium: "média", low: "baixa" }

/** Códigos estáveis de motivo (espelham MOTIVO_CODIGOS da API). */
const MOTIVO_CODIGO_PAREDE_FISICA = "parede_fisica_verificacao"
const MOTIVO_CODIGO_VERIFICACAO_MANUAL = "verificacao_manual"
const MOTIVO_CODIGO_INCONCLUSIVO_SEM_RESPOSTA = "inconclusivo_sem_resposta"
/** Fallback visível quando a API devolve motivo null/ausente (nunca seção vazia). */
const MOTIVO_NAO_REGISTRADO = "Motivo não registrado para esta verificação."

/** Lê coluna snake_case com fallback para camelCase (linhas cruas do SQL). */
function campo(row: Row | undefined, snake: string, camel: string): unknown {
  if (!row) return undefined
  return row[snake] ?? row[camel]
}

function texto(value: unknown): string {
  if (value === null || value === undefined || value === "") return "--"
  return String(value)
}

/** Parser único de data/hora: aceita Date, ISO "…T…" ou "YYYY-MM-DD HH:mm:ss" do MySQL. */
function paraData(value: unknown): Date | null {
  if (value === null || value === undefined || value === "") return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  const raw = String(value)
  const date = new Date(raw.includes("T") ? raw : raw.replace(" ", "T") + "Z")
  return Number.isNaN(date.getTime()) ? null : date
}

function textoOuVazio(value: unknown): string {
  if (value === null || value === undefined) return ""
  return String(value).trim()
}

/** Linha rotulada do bloco de detalhes do motivo (omite quando o valor falta). */
function DetalheMotivo({ rotulo, valor, testId }: { rotulo: string; valor: unknown; testId: string }): ReactNode {
  const conteudo = textoOuVazio(valor)
  if (conteudo === "") return null
  return (
    <Typography variant="body2" data-testid={testId}>
      {rotulo}: {conteudo}
    </Typography>
  )
}

/**
 * Seção 'Motivo' do detalhe (task-p2-1380, subtarefa 2): explica POR QUE a
 * verificação falhou/ficou inconclusiva. Status failed, inconclusive e
 * awaiting_human (R5 — subtarefa 4: limbo de parede terminalizado, o motivo
 * nomeado postdeploy_wall_limbo_awaiting_human explica o encerramento e o
 * caminho "Refazer"); os demais preservam o layout atual (sem seção).
 */
function SecaoMotivo({ detail }: { detail: VerificacaoDetalhe | null }): ReactNode {
  const status = typeof detail?.status === "string" ? detail.status : ""
  if (status !== "failed" && status !== "inconclusive" && status !== "awaiting_human") return null
  const severidade = status === "failed" ? "error" : "warning"
  const motivo = detail?.motivo ?? null
  const codigo = textoOuVazio(motivo?.codigo)
  const fonte = textoOuVazio(motivo?.fonte)
  const descricao = textoOuVazio(motivo?.descricao)
  const detalhes = motivo?.detalhes && typeof motivo.detalhes === "object" ? motivo.detalhes : {}
  const semMotivo = descricao === ""

  return (
    <Box data-testid="vpd-motivo-secao">
      <Typography variant="subtitle2" data-testid="vpd-motivo-titulo">Motivo</Typography>
      <Alert severity={severidade} sx={{ mt: 0.5 }} data-testid="vpd-motivo">
        {semMotivo ? (
          <Typography variant="body2" data-testid="vpd-motivo-fallback">{MOTIVO_NAO_REGISTRADO}</Typography>
        ) : (
          <Stack spacing={0.5}>
            <Typography variant="body2" data-testid="vpd-motivo-descricao">{descricao}</Typography>
            <Typography variant="caption" color="text.secondary" data-testid="vpd-motivo-origem">
              Código: {codigo === "" ? "--" : codigo} · Fonte: {fonte === "" ? "--" : fonte}
            </Typography>

            {codigo === MOTIVO_CODIGO_PAREDE_FISICA && (
              <Box data-testid="vpd-motivo-parede-fisica" sx={{ mt: 0.5 }}>
                <DetalheMotivo rotulo="Rótulo" valor={detalhes["label"]} testId="vpd-motivo-label" />
                <DetalheMotivo rotulo="Assinatura" valor={detalhes["signature"]} testId="vpd-motivo-signature" />
                <DetalheMotivo rotulo="Erro" valor={detalhes["error"]} testId="vpd-motivo-error" />
                <DetalheMotivo rotulo="Tentativas" valor={detalhes["attempts"]} testId="vpd-motivo-attempts" />
                <DetalheMotivo rotulo="Modelo" valor={detalhes["model"]} testId="vpd-motivo-model" />
              </Box>
            )}

            {codigo === MOTIVO_CODIGO_VERIFICACAO_MANUAL && (
              <Box data-testid="vpd-motivo-manual" sx={{ mt: 0.5 }}>
                <Typography variant="body2" data-testid="vpd-motivo-manual-texto">
                  Deploy manual: verificação humana obrigatória — sem instrução automática do motor.
                </Typography>
                <DetalheMotivo rotulo="Instrução" valor={detalhes["instruction"]} testId="vpd-motivo-instruction" />
              </Box>
            )}

            {codigo === MOTIVO_CODIGO_INCONCLUSIVO_SEM_RESPOSTA && (
              <Box data-testid="vpd-motivo-inconclusivo-sem-resposta" sx={{ mt: 0.5 }}>
                <Typography variant="body2" data-testid="vpd-motivo-inconclusivo-texto">
                  Verificação INCONCLUSIVO sem resposta bruta do modelo — parede física, não veredito.
                </Typography>
                <DetalheMotivo rotulo="Erro" valor={detalhes["error"]} testId="vpd-motivo-inconclusivo-error" />
                <DetalheMotivo rotulo="Tentativas" valor={detalhes["attempts"]} testId="vpd-motivo-inconclusivo-attempts" />
                <DetalheMotivo rotulo="Modelo" valor={detalhes["model"]} testId="vpd-motivo-inconclusivo-model" />
                <DetalheMotivo rotulo="Motivo do bloqueio" valor={detalhes["blockReason"]} testId="vpd-motivo-block-reason" />
              </Box>
            )}
          </Stack>
        )}
      </Alert>
    </Box>
  )
}

/** Tarefa sem sessão criada: monitor_session_key ausente/vazia (0141). */
function sessaoMonitorAusente(row: VerificacaoLista | null | undefined): boolean {
  const key = campo(row as Row, "monitor_session_key", "monitorSessionKey")
  return key === null || key === undefined || String(key).trim() === ""
}

/** Idade (minutos inteiros) desde o último updated_at; null se ausente/ inválida. */
function idadeAtualizacaoMin(row: VerificacaoLista | null | undefined, agora: Date): number | null {
  const atualizado = paraData(campo(row as Row, "updated_at", "updatedAt"))
  if (atualizado === null) return null
  return Math.max(0, Math.floor((agora.getTime() - atualizado.getTime()) / 60_000))
}

export type OpcoesBadgeSemSessao = { agora?: Date; limiteMin?: number }

/**
 * Predicado do badge 'sem sessão há > Xmin': SOMENTE status running + sessão
 * ausente + idade do updated_at acima do limite configurável (default = TTL
 * da lease de intenção). Qualquer outra combinação ⇒ false.
 */
export function deveExibirBadgeSemSessao(
  row: VerificacaoLista | null | undefined,
  opcoes: OpcoesBadgeSemSessao = {},
): boolean {
  if (!row) return false
  if (String(row.status ?? "") !== "running") return false
  if (!sessaoMonitorAusente(row)) return false
  const agora = opcoes.agora ?? new Date()
  const idade = idadeAtualizacaoMin(row, agora)
  if (idade === null) return false
  const limite = opcoes.limiteMin ?? SESSAO_AUSENTE_LIMITE_MIN_PADRAO
  return idade > limite
}

/** Janela de 48h da retomada (fim do lote) — leitura apenas, sem ação. */
export function janelaRetomada48h(
  row: VerificacaoLista | null | undefined,
  agora: Date,
): { dentro: boolean | null; fim: Date | null } {
  const fim = paraData(campo(row as Row, "batch_finished_at", "batchFinishedAt"))
  if (fim === null) return { dentro: null, fim: null }
  const limite = agora.getTime() - JANELA_RETOMADA_HORAS * 3_600_000
  return { dentro: fim.getTime() >= limite, fim }
}

type EstadoLease =
  | { situacao: "sem-lease"; venceEm: null }
  | { situacao: "viva"; venceEm: Date }
  | { situacao: "vencida"; venceEm: Date }

/** Lease de intenção correlacionada (motor_active_executions via claim_execution_id). */
export function estadoLeaseIntencao(
  row: VerificacaoLista | null | undefined,
  agora: Date,
): EstadoLease {
  const venceEm = paraData(campo(row as Row, "lease_expires_at", "leaseExpiresAt"))
  if (venceEm === null) return { situacao: "sem-lease", venceEm: null }
  return venceEm.getTime() > agora.getTime()
    ? { situacao: "viva", venceEm }
    : { situacao: "vencida", venceEm }
}

/** Data/hora legível (pt-BR, UTC — forma de exibição da tela). */
function formatarDataHora(value: unknown): string {
  if (value === null || value === undefined || value === "") return "--"
  const date = paraData(value)
  if (date === null) return String(value)
  return date.toLocaleString("pt-BR", { timeZone: "UTC" })
}

function numero(value: unknown): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Link para o detalhe de uma tarefa no Mapa de agentes (OperationMapScreen).
 * Segue o mesmo contrato do sino de notificações (apps/web NotificacoesSino):
 * evento `bg:navigate` consumido pelo shell GeradorSistema.
 */
function abrirTarefaNoMapa(tarefaId: unknown): void {
  if (tarefaId === null || tarefaId === undefined || tarefaId === "") return
  window.dispatchEvent(
    new CustomEvent("bg:navigate", { detail: { path: "mapa-agentes", tarefaId: String(tarefaId) } }),
  )
}

/**
 * Refazer humano (refazer-verificacao-posdeploy-1, subtarefa 2384): traduz os
 * erros canônicos do POST .../:id/refazer (docs/VERIFICACOES-POS-DEPLOY-UI.md:
 * 201 sucesso, 404 inexistente, 409 status nem 'failed' nem 'inconclusive', 403 operador sem
 * permissão de escrita) em mensagem amigável; falha de rede/inesperada cai no
 * ramo genérico sem quebrar a tela.
 */
function mensagemErroRefazer(cause: unknown): string {
  const status = typeof (cause as { status?: unknown } | null)?.status === "number"
    ? (cause as { status: number }).status
    : null
  if (status === 409) return "Esta verificação não está mais em falha nem inconclusiva — a lista foi atualizada por outra ação. Recarregue e tente novamente."
  if (status === 404) return "Verificação não encontrada — ela pode ter sido removida. Recarregue a lista."
  if (status === 403) return "Sem permissão para refazer verificações (requer perfil admin ou gerente)."
  if (cause instanceof Error && cause.message) return `Não foi possível refazer a verificação: ${cause.message}`
  return "Não foi possível refazer a verificação. Verifique a conexão e tente novamente."
}

/** Chip colorido do status da verificação (ENUM real da tabela). */
function ChipStatus({ status }: { status: unknown }) {
  const chave = String(status ?? "") as StatusVerificacao
  if (!(chave in ROTULO_STATUS)) return <Chip size="small" label={texto(status)} />
  return <Chip size="small" color={COR_STATUS[chave]} label={ROTULO_STATUS[chave]} data-testid={`vpd-status-${chave}`} />
}

/** Normaliza o estado propagado devolvido pela API (tolerante a nulos). */
function lerConsistenciaPropagada(row: Row | null | undefined): { por: string; em: string; cadeia: number[] } | null {
  const bruto = campo(row as Row | undefined, "consistencia_propagada", "consistenciaPropagada")
  if (!bruto || typeof bruto !== "object") return null
  const obj = bruto as Row
  const por = textoOuVazio(obj.por)
  const em = textoOuVazio(obj.em)
  const cadeiaBruta = Array.isArray(obj.cadeia) ? obj.cadeia : []
  const cadeia = cadeiaBruta.map((item) => Number(item)).filter((n) => Number.isFinite(n))
  if (por === "" && em === "" && cadeia.length === 0) return null
  return { por, em, cadeia }
}

/**
 * Chip do estado PROPAGADO (subtarefa 3): 'Consistente — resolvido pela
 * correção <external_id>'. Visual distinto do CONSISTENTE direto (outline,
 * ícone ausente) e ACRESCENTADO ao ChipStatus — o veredito original continua
 * visível como histórico/auditoria.
 */
function ChipConsistenciaPropagada({ row }: { row: Row | null | undefined }) {
  const propagada = lerConsistenciaPropagada(row)
  if (!propagada) return null
  const sufixo = propagada.por === "" ? "--" : propagada.por
  return (
    <Chip
      size="small"
      color="success"
      variant="outlined"
      label={`Consistente — resolvido pela correção ${sufixo}`}
      data-testid="vpd-chip-consistencia-propagada"
    />
  )
}

/**
 * Badge 'sem sessão há > Xmin': sinaliza claim órfão (running + monitor_session_key
 * vazia + updated_at além do limite — default = TTL da lease de intenção).
 * Não renderiza nada quando o predicado não casa.
 */
function ChipSemSessao({ row, limiteMin }: { row: VerificacaoLista | null | undefined; limiteMin: number }) {
  const agora = new Date()
  if (!deveExibirBadgeSemSessao(row, { agora, limiteMin })) return null
  const idade = idadeAtualizacaoMin(row, agora) ?? 0
  return (
    <Chip
      size="small"
      color="warning"
      variant="outlined"
      label={`sem sessão há ${idade} min`}
      data-testid="vpd-badge-sem-sessao"
    />
  )
}

/** Rótulo legível da tarefa do lote: "Título · external_id". */
function rotuloTarefa(tarefa: TarefaLote): string {
  const externalId = texto(tarefa.external_id)
  const titulo = texto(tarefa.titulo)
  return externalId === "--" ? titulo : `${titulo} · ${externalId}`
}

/**
 * Seção 'Tarefas corretivas' (tarefa task-p2-1376, subtarefa 2432):
 * id + título das tarefas que o Monitor criou para um veredito incongruente.
 *
 * Regras de exibição:
 * - aparece quando status='incongruent' OU `tarefasCorretivas` não-vazio;
 * - payload antigo sem o campo → array vazio tolerado (sem crash);
 * - incongruente sem corretivas → estado vazio explícito.
 */
function SecaoTarefasCorretivas({ detail }: { detail: VerificacaoDetalhe }): ReactNode {
  // snake_case com fallback camelCase (mesmo padrão de leitura da tela).
  const bruto = campo(detail as Row, "tarefas_corretivas", "tarefasCorretivas")
  const lista = Array.isArray(bruto) ? bruto.filter((item): item is TarefaCorretiva => Boolean(item) && typeof item === "object") : []
  const incongruente = String(campo(detail as Row, "status", "status") ?? "") === "incongruent"

  if (!incongruente && lista.length === 0) return null

  return (
    <Box data-testid="vpd-tarefas-corretivas">
      <Typography variant="subtitle2">Tarefas corretivas ({lista.length})</Typography>
      {lista.length === 0 ? (
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }} data-testid="vpd-corretivas-vazio">
          Nenhuma tarefa corretiva registrada para esta verificação.
        </Typography>
      ) : (
        <Stack spacing={0.5} sx={{ mt: 0.5 }}>
          {lista.map((corretiva, cIndex) => {
            const id = campo(corretiva as Row, "id", "id")
            const externalId = texto(campo(corretiva as Row, "external_id", "externalId"))
            const titulo = texto(campo(corretiva as Row, "titulo", "title"))
            // Formato sugerido pela subtarefa: `#<id> · <external_id> — <titulo>`;
            // campos ausentes caem no '--' padrão de texto() sem quebrar o rótulo.
            const rotulo = `#${texto(id)} · ${externalId} — ${titulo}`
            return id === null || id === undefined || id === "" ? (
              <Typography key={cIndex} variant="body2">{rotulo}</Typography>
            ) : (
              <Button
                key={cIndex}
                size="small"
                data-testid={`vpd-corretiva-${id}`}
                onClick={() => abrirTarefaNoMapa(id)}
              >
                {rotulo}
              </Button>
            )
          })}
        </Stack>
      )}
    </Box>
  )
}

/** Tela "Verificações pós-deploy" (tela-verificacoes-posdeploy-20261215): veredito do Monitor. */
/**
 * Seção 'Consistência propagada' (tarefa revisão-da-incongruente, subtarefa 3):
 * explica POR QUEM a tarefa-origem desta verificação foi dada como consistente,
 * sem apagar o veredito INCONGRUENTE original (que segue na seção Veredito).
 */
function SecaoConsistenciaPropagada({ detail }: { detail: VerificacaoDetalhe }): ReactNode {
  const propagada = lerConsistenciaPropagada(detail as Row)
  if (!propagada) return null
  return (
    <Box data-testid="vpd-consistencia-propagada">
      <Typography variant="subtitle2">Consistência propagada</Typography>
      <Stack spacing={0.5} sx={{ mt: 0.5 }}>
        <Typography variant="body2" data-testid="vpd-prop-resolvido-por">
          Consistente — resolvido pela correção {propagada.por === "" ? "--" : propagada.por}
        </Typography>
        {propagada.em !== "" && (
          <Typography variant="body2" color="text.secondary" data-testid="vpd-prop-em">
            Verificação propagadora: {propagada.em}
          </Typography>
        )}
        {propagada.cadeia.length > 0 && (
          <Typography variant="body2" color="text.secondary" data-testid="vpd-prop-cadeia">
            Cadeia de correções: {propagada.cadeia.map((id) => `#${id}`).join(" → ")}
          </Typography>
        )}
        <Typography variant="caption" color="text.secondary" data-testid="vpd-prop-nota">
          O veredito original permanece registrado como histórico de auditoria.
        </Typography>
      </Stack>
    </Box>
  )
}

export default function VerificacoesPosDeployScreen(
  { limiteSessaoAusenteMin = SESSAO_AUSENTE_LIMITE_MIN_PADRAO }: { limiteSessaoAusenteMin?: number } = {},
): ReactNode {
  const api = useApi() as Api | undefined
  const [form, setForm] = useState<Filtros>(filtrosVazios)
  const [aplicados, setAplicados] = useState<Filtros>(filtrosVazios)
  const [rows, setRows] = useState<VerificacaoLista[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(paginaInicial)
  const [pageSize, setPageSize] = useState(tamanhoPaginaInicial)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [detail, setDetail] = useState<VerificacaoDetalhe | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  // Refazer humano (subtarefa 2384): id em voo + feedback global (snackbar).
  const [refazendoId, setRefazendoId] = useState<number | null>(null)
  const [feedback, setFeedback] = useState<{ severity: "success" | "error"; mensagem: string } | null>(null)

  const carregar = useCallback(async (silencioso = false) => {
    if (!api) { setLoading(false); setError("A conexão com a API ainda não está disponível.") ; return }
    if (!silencioso) {
      setLoading(true)
      setError(null)
    }
    try {
      const result = await api.http.request<ListaResult>("GET", "/gerenteagentes/motor-v3/verificacoes-pos-deploy", {
        auth: "access",
        query: {
          status: aplicados.status || undefined,
          tarefa: aplicados.tarefa || undefined,
          de: aplicados.de || undefined,
          ate: aplicados.ate || undefined,
          page,
          pageSize,
        },
      })
      setRows(result.items ?? [])
      setTotal(numero(result.total))
    } catch (cause) {
      if (!silencioso) {
        setRows([])
        setTotal(0)
        setError(cause instanceof Error ? cause.message : "Não foi possível carregar as verificações pós-deploy.")
      }
    } finally {
      if (!silencioso) setLoading(false)
    }
  }, [api, aplicados, page, pageSize])

  useEffect(() => { void carregar() }, [carregar])

  // ---- Auto-refresh (task-p2-1385, subtarefa 2) -----------------------------
  // Espelho do último carregar + da lista: o intervalo lê por ref e nunca é
  // recriado a cada mudança de estado (só quando há/ deixa de haver linha
  // transitória).
  const carregarRef = useRef(carregar)
  carregarRef.current = carregar
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  const apiRef = useRef(api)
  apiRef.current = api
  const selecionarRef = useRef<(id: number) => Promise<void>>(() => Promise.resolve())
  const selectedIdRef = useRef<number | null>(selectedId)
  selectedIdRef.current = selectedId
  const emVooRef = useRef(false)

  const haTransitorio = temStatusTransitorio(rows)

  useEffect(() => {
    if (!haTransitorio) return undefined
    let cancelado = false
    async function ciclo() {
      if (emVooRef.current || cancelado) return
      emVooRef.current = true
      const idAberto = selectedIdRef.current
      const statusAntes = idAberto !== null
        ? String((rowsRef.current.find(item => numero(item.id) === idAberto)?.status) ?? "")
        : ""
      try {
        await carregarRef.current(true)
        // Painel de detalhe aberto: se a linha mudou de status, recarrega o
        // detalhe também (best-effort — falha não derruba a tela).
        if (idAberto !== null && apiRef.current) {
          const statusDepois = String((rowsRef.current.find(item => numero(item.id) === idAberto)?.status) ?? "")
          if (statusDepois !== statusAntes) {
            selecionarRef.current(idAberto).catch(() => undefined)
          }
        }
      } finally {
        emVooRef.current = false
      }
    }
    const timer = setInterval(() => { void ciclo() }, POLLING_POS_DEPLOY_MS)
    return () => {
      cancelado = true
      clearInterval(timer)
    }
  }, [haTransitorio, api])

  const selecionar = useCallback(async (id: number) => {
    if (!api) { setDetailError("A conexão com a API ainda não está disponível."); return }
    setSelectedId(id)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(true)
    try {
      const result = await api.http.request<VerificacaoDetalhe>("GET", `/gerenteagentes/motor-v3/verificacoes-pos-deploy/${id}`, { auth: "access" })
      setDetail(result)
    } catch (cause) {
      setDetail(null)
      setDetailError(cause instanceof Error ? cause.message : "Não foi possível carregar o detalhe da verificação.")
    } finally {
      setDetailLoading(false)
    }
  }, [api])
  selecionarRef.current = selecionar

  const fecharDetalhe = () => { setSelectedId(null); setDetail(null); setDetailError(null) }

  /**
   * Botão 'Refazer' (linhas com status='failed' OU status='inconclusive'
   * — tarefa task-p2-1362): POST .../:id/refazer (seq 1, subtarefa 2383)
   * reenfileira a verificação como pendente; em sucesso recarrega a lista
   * (linha reaparece como 'Pendente') e confirma via snackbar;
   * 409/404/rede viram mensagem amigável sem crash.
   */
  const refazer = useCallback(async (id: number) => {
    if (!api) { setFeedback({ severity: "error", mensagem: "A conexão com a API ainda não está disponível." }); return }
    setRefazendoId(id)
    try {
      await api.http.request("POST", `/gerenteagentes/motor-v3/verificacoes-pos-deploy/${id}/refazer`, { auth: "access" })
      setFeedback({ severity: "success", mensagem: `Verificação ${id} reenfileirada — voltou para a fila como pendente.` })
      await carregar()
    } catch (cause) {
      setFeedback({ severity: "error", mensagem: mensagemErroRefazer(cause) })
    } finally {
      setRefazendoId(null)
    }
  }, [api, carregar])

  const aplicarFiltros = (event: FormEvent) => {
    event.preventDefault()
    setAplicados({ ...form })
    setPage(paginaInicial)
  }

  const limparFiltros = () => {
    setForm(filtrosVazios)
    setAplicados(filtrosVazios)
    setPage(paginaInicial)
  }

  const verdict = detail?.verdict ?? null
  const findings = Array.isArray(verdict?.findings) ? verdict!.findings ?? [] : []
  const healedNote = verdict && typeof verdict.healedNote === "string" && verdict.healedNote !== "" ? verdict.healedNote : null
  // Regressão do incidente 2026-12-15 (casos 431/443/454): raw rasgado por
  // newline → parseable=false no JSON persistido. O badge cobre parseable=false
  // E o JSON inválido (verdictParseError).
  const naoParseavel = verdictParseErrorFlag(detail)
  const manual = detail?.manual === true
  const consoleSession = typeof detail?.consoleSession === "string" && detail.consoleSession !== "" ? detail.consoleSession : null
  const mission = typeof detail?.mission === "string" && detail.mission !== "" ? detail.mission : null

  // ---- Predicados de retomada (leitura apenas, sem ação) --------------------
  const agoraRetomada = new Date()
  const janelaLote = janelaRetomada48h(detail, agoraRetomada)
  const rotuloJanelaLote =
    janelaLote.dentro === null ? "--" : janelaLote.dentro ? "dentro" : "fora"
  const leaseIntencao = estadoLeaseIntencao(detail, agoraRetomada)
  const rotuloLease =
    leaseIntencao.situacao === "sem-lease"
      ? "sem lease registrada"
      : leaseIntencao.situacao === "viva"
        ? `viva (vence em ${formatarDataHora(leaseIntencao.venceEm)})`
        : `vencida desde ${formatarDataHora(leaseIntencao.venceEm)}`
  const statusUltimoVeredito = verdict !== null && typeof verdict.status === "string" && verdict.status !== "" ? verdict.status : null
  const sessaoReal = typeof detail?.monitor_session_key === "string" && detail.monitor_session_key !== "" ? detail.monitor_session_key : null
  const sessaoPrevista = typeof detail?.session_key_expected === "string" && detail.session_key_expected !== "" ? detail.session_key_expected : null

  return (
    <Stack spacing={2} data-testid="verificacoes-pos-deploy-screen">
      <Box>
        <Typography variant="h4" fontWeight={700}>Verificações pós-deploy</Typography>
        <Typography color="text.secondary">
          Resultado da análise do Monitor após cada deploy: veredito (consistente, incongruente,
          inconclusivo), achados e resposta bruta. Clique em uma linha para ver o veredito completo —
          inclusive quando o texto estiver rasgado e não parseável.
        </Typography>
      </Box>

      <Paper variant="outlined" sx={{ p: 2 }} component="form" onSubmit={aplicarFiltros}>
        <Stack direction={{ xs: "column", md: "row" }} spacing={1.5} useFlexGap flexWrap="wrap">
          <TextField
            data-testid="vpd-filtro-status"
            label="Status"
            size="small"
            select
            value={form.status}
            onChange={(event) => setForm({ ...form, status: event.target.value })}
            sx={{ minWidth: { md: 180 } }}
          >
            <MenuItem value="">Todos</MenuItem>
            {STATUS_OPCOES.map((opcao) => (
              <MenuItem key={opcao} value={opcao}>{ROTULO_STATUS[opcao]}</MenuItem>
            ))}
          </TextField>
          <TextField
            data-testid="vpd-filtro-tarefa"
            label="Tarefa (id ou external_id)"
            size="small"
            value={form.tarefa}
            onChange={(event) => setForm({ ...form, tarefa: event.target.value })}
            sx={{ minWidth: { md: 240 } }}
          />
          <TextField data-testid="vpd-filtro-de" label="De" type="date" size="small" value={form.de} onChange={(event) => setForm({ ...form, de: event.target.value })} InputLabelProps={{ shrink: true }} />
          <TextField data-testid="vpd-filtro-ate" label="Até" type="date" size="small" value={form.ate} onChange={(event) => setForm({ ...form, ate: event.target.value })} InputLabelProps={{ shrink: true }} />
          <Stack direction="row" spacing={1}>
            <Button type="submit" variant="contained" startIcon={<SearchRounded />} data-testid="vpd-aplicar">Filtrar</Button>
            <Button type="button" onClick={limparFiltros} data-testid="vpd-limpar">Limpar</Button>
          </Stack>
        </Stack>
      </Paper>

      {error && <Alert severity="error" data-testid="vpd-erro">{error}</Alert>}

      <Paper variant="outlined" sx={{ overflow: "auto" }}>
        {loading ? (
          <Stack alignItems="center" sx={{ py: 4 }} data-testid="vpd-carregando"><CircularProgress /></Stack>
        ) : (
          <>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell sx={{ fontWeight: 700 }}>ID</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Tarefa</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Lote</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Status</TableCell>
                  <TableCell sx={{ fontWeight: 700 }} align="right">Retries</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Criada em</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Atualizada em</TableCell>
                  <TableCell sx={{ fontWeight: 700 }}>Ações</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.length === 0 ? (
                  <TableRow data-testid="vpd-vazio">
                    <TableCell colSpan={8} sx={{ textAlign: "center", color: "text.secondary" }}>Nenhuma verificação pós-deploy registrada.</TableCell>
                  </TableRow>
                ) : rows.map((row, index) => {
                  const id = numero(row.id ?? index + 1)
                  const tarefas = Array.isArray(row.tarefas) ? row.tarefas : []
                  return (
                    <TableRow
                      key={String(row.id ?? index)}
                      hover
                      onClick={() => void selecionar(id)}
                      data-testid={`vpd-linha-${id}`}
                      selected={selectedId === id}
                      sx={{ cursor: "pointer" }}
                    >
                      <TableCell>{id}</TableCell>
                      <TableCell sx={{ maxWidth: 320 }}>
                        {tarefas.length === 0 ? "--" : tarefas.map((tarefa, tIndex) => {
                          const tarefaId = campo(tarefa as Row, "id", "id")
                          return tarefaId === null || tarefaId === undefined || tarefaId === "" ? (
                            <Typography key={tIndex} variant="body2">{rotuloTarefa(tarefa)}</Typography>
                          ) : (
                            <Button
                              key={tIndex}
                              size="small"
                              data-testid={`vpd-linha-tarefa-${id}-${tarefaId}`}
                              onClick={(event) => { event.stopPropagation(); abrirTarefaNoMapa(tarefaId) }}
                            >
                              {rotuloTarefa(tarefa)}
                            </Button>
                          )
                        })}
                      </TableCell>
                      <TableCell sx={{ whiteSpace: "nowrap" }}>{texto(row.batch_id)}</TableCell>
                      <TableCell>
                        <Stack direction="row" spacing={0.5} alignItems="center" flexWrap="wrap" useFlexGap>
                          <ChipStatus status={row.status} />
                          <ChipConsistenciaPropagada row={row as Row} />
                          <ChipSemSessao row={row} limiteMin={limiteSessaoAusenteMin} />
                        </Stack>
                      </TableCell>
                      <TableCell align="right">{numero(row.retry_count)}</TableCell>
                      <TableCell sx={{ whiteSpace: "nowrap" }}>{formatarDataHora(row.created_at)}</TableCell>
                      <TableCell sx={{ whiteSpace: "nowrap" }}>{formatarDataHora(row.updated_at)}</TableCell>
                      <TableCell>
                        {(row.status === "failed" || row.status === "inconclusive" || row.status === "awaiting_human") && (
                          <Button
                            size="small"
                            variant="outlined"
                            color={row.status === "failed" ? "error" : "warning"}
                            disabled={refazendoId === id}
                            data-testid={`vpd-refazer-${id}`}
                            onClick={(event) => { event.stopPropagation(); void refazer(id) }}
                          >
                            {refazendoId === id ? "Refazendo…" : "Refazer"}
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            <TablePagination
              component="div"
              count={total}
              page={Math.max(page - 1, 0)}
              onPageChange={(_, next) => setPage(next + 1)}
              rowsPerPage={pageSize}
              onRowsPerPageChange={(event) => { setPageSize(Number(event.target.value) || tamanhoPaginaInicial); setPage(paginaInicial) }}
              rowsPerPageOptions={[10, 20, 50, 100]}
              labelRowsPerPage="Linhas por página:"
              slotProps={{ actions: { nextButton: { "aria-label": "Próxima página" }, previousButton: { "aria-label": "Página anterior" } } }}
              data-testid="vpd-paginacao"
            />
          </>
        )}
      </Paper>

      {(selectedId !== null) && (
        <Paper variant="outlined" sx={{ p: 2 }} data-testid="vpd-detalhe">
          {detailLoading ? (
            <Stack alignItems="center" sx={{ py: 3 }} data-testid="vpd-detalhe-carregando"><CircularProgress /></Stack>
          ) : detailError ? (
            <Alert severity="error" data-testid="vpd-detalhe-erro">{detailError}</Alert>
          ) : detail ? (
            <Stack spacing={2}>
              <Stack direction="row" spacing={1} alignItems="center" justifyContent="space-between">
                <Typography variant="h6">Verificação #{texto(detail.id ?? selectedId)}</Typography>
                <Button size="small" onClick={fecharDetalhe} data-testid="vpd-detalhe-fechar">Fechar</Button>
              </Stack>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap alignItems="center">
                <ChipStatus status={detail.status} />
                <ChipConsistenciaPropagada row={detail as Row} />
                <ChipSemSessao row={detail} limiteMin={limiteSessaoAusenteMin} />
                {naoParseavel && <Chip size="small" color="error" variant="outlined" label="não parseável" data-testid="vpd-badge-nao-parseavel" />}
                {manual && <Chip size="small" color="info" variant="outlined" label="verificação manual" data-testid="vpd-chip-manual" />}
                {mission !== null && <Chip size="small" label={`Missão: ${mission}`} data-testid="vpd-chip-missao" />}
                <Chip size="small" label={`Lote: ${texto(detail.batch_id)}`} />
                <Chip size="small" label={`Status do lote: ${texto(detail.batch_status)}`} />
                <Chip size="small" label={`Retries: ${numero(detail.retry_count)}`} />
                <Chip size="small" label={`Criada: ${formatarDataHora(detail.created_at)}`} />
                <Chip size="small" label={`Atualizada: ${formatarDataHora(detail.updated_at)}`} />
              </Stack>

              {healedNote !== null && (
                <Alert severity="info" data-testid="vpd-healed-note">
                  Texto do veredito reparado antes do parse: {healedNote}
                </Alert>
              )}

              <SecaoMotivo detail={detail} />

              <Box>
                <Typography variant="subtitle2">Tarefas do lote ({Array.isArray(detail.tarefas) ? detail.tarefas!.length : 0})</Typography>
                {Array.isArray(detail.tarefas) && detail.tarefas!.length > 0 ? (
                  <Stack spacing={0.5} sx={{ mt: 0.5 }}>
                    {detail.tarefas!.map((tarefa, tIndex) => {
                      const tarefaId = campo(tarefa as Row, "id", "id")
                      return tarefaId === null || tarefaId === undefined || tarefaId === "" ? (
                        <Typography key={tIndex} variant="body2">{rotuloTarefa(tarefa)}</Typography>
                      ) : (
                        <Button
                          key={tIndex}
                          size="small"
                          data-testid={`vpd-detalhe-tarefa-${tarefaId}`}
                          onClick={() => abrirTarefaNoMapa(tarefaId)}
                        >
                          {rotuloTarefa(tarefa)}
                        </Button>
                      )
                    })}
                  </Stack>
                ) : (
                  <Typography variant="body2" color="text.secondary">--</Typography>
                )}
              </Box>

              <SecaoTarefasCorretivas detail={detail} />

              <SecaoConsistenciaPropagada detail={detail} />

              <Divider />
              <Box>
                <Typography variant="subtitle2">Veredito (resposta bruta do Monitor)</Typography>
                {manual ? (
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                    Verificação manual registrada pelo PostDeployVerifier: sem resposta bruta (raw) para exibição.
                  </Typography>
                ) : detail.verdictParseError === true || verdict === null ? (
                  <Alert severity="warning" sx={{ mt: 0.5 }} data-testid="vpd-raw-invalido">
                    O JSON armazenado é inválido ou não é um objeto — o raw não pôde ser exibido.
                  </Alert>
                ) : (
                  <Box
                    component="pre"
                    data-testid="vpd-raw"
                    sx={{
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                      bgcolor: "action.hover",
                      p: 1.5,
                      borderRadius: 1,
                      fontFamily: "monospace",
                      fontSize: 13,
                      mt: 0.5,
                      m: 0,
                    }}
                  >
                    {typeof verdict?.raw === "string" && verdict.raw !== "" ? verdict.raw : "--"}
                  </Box>
                )}
              </Box>

              <Box>
                <Typography variant="subtitle2">Achados ({findings.length})</Typography>
                {findings.length === 0 ? (
                  <Typography variant="body2" color="text.secondary" data-testid="vpd-findings-vazio">--</Typography>
                ) : (
                  <Table size="small" data-testid="vpd-findings">
                    <TableHead>
                      <TableRow>
                        <TableCell sx={{ fontWeight: 700 }}>Tarefa</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Severidade</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Descrição</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Evidência</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {findings.map((finding, fIndex) => (
                        <TableRow key={fIndex} data-testid={`vpd-finding-${fIndex}`}>
                          <TableCell sx={{ whiteSpace: "nowrap" }}>{texto(finding.taskId)}</TableCell>
                          <TableCell sx={{ whiteSpace: "nowrap" }}>{ROTULO_SEVERITY[String(finding.severity)] ?? texto(finding.severity)}</TableCell>
                          <TableCell sx={{ maxWidth: 360 }}>{texto(finding.description)}</TableCell>
                          <TableCell sx={{ maxWidth: 360 }}>{texto(finding.evidence)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </Box>

              <Divider />
              <Box>
                <Typography variant="subtitle2">Sessão do Console</Typography>
                <Typography variant="body2" data-testid="vpd-console-session">
                  {consoleSession !== null ? (
                    <Box component="a" href={consoleSession} target="_blank" rel="noreferrer" sx={{ color: "primary.main", wordBreak: "break-all" }}>
                      {consoleSession}
                    </Box>
                  ) : "--"}
                </Typography>
              </Box>

              <Box>
                <Typography variant="subtitle2">Auditoria do lote</Typography>
                <Stack direction="row" spacing={2} flexWrap="wrap" useFlexGap>
                  <Typography variant="body2">Branch base: {texto(detail.base_branch)}</Typography>
                  <Typography variant="body2" sx={{ fontFamily: "monospace" }}>Commit esperado: {texto(detail.expected_commit)}</Typography>
                  <Typography variant="body2">Início do lote: {formatarDataHora(detail.batch_started_at)}</Typography>
                  <Typography variant="body2">Fim do lote: {formatarDataHora(detail.batch_finished_at)}</Typography>
                </Stack>
              </Box>

              <Divider />
              <Box data-testid="vpd-retomada">
                <Typography variant="subtitle2">Retomada</Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
                  Predicados que a retomada do Monitor avalia hoje (leitura apenas — nenhuma ação é disparada aqui).
                </Typography>
                <Stack spacing={0.5}>
                  <Typography variant="body2" data-testid="vpd-retomada-fim-lote">
                    Fim do lote (finished_at): {formatarDataHora(detail.batch_finished_at)}
                  </Typography>
                  <Typography variant="body2" data-testid="vpd-retomada-janela-48h">
                    Janela de {JANELA_RETOMADA_HORAS}h do lote: {rotuloJanelaLote}
                  </Typography>
                  <Typography variant="body2" data-testid="vpd-retomada-retry-count">
                    Retry_count maior que zero: {numero(detail.retry_count) > 0 ? "sim" : "não"} (retry_count={numero(detail.retry_count)})
                  </Typography>
                  <Typography variant="body2" data-testid="vpd-retomada-lease">
                    Lease de intenção: {rotuloLease}
                  </Typography>
                  <Typography variant="body2" data-testid="vpd-retomada-ultimo-veredito">
                    Status do último veredito: {texto(statusUltimoVeredito)}
                  </Typography>
                  <Typography variant="body2" data-testid="vpd-retomada-execucao">
                    Execução do claim: {texto(detail.claim_execution_id)}
                  </Typography>
                  <Typography variant="body2" data-testid="vpd-retomada-sessao">
                    Sessão do Monitor — real: {texto(sessaoReal)} · prevista: {texto(sessaoPrevista)}
                  </Typography>
                </Stack>
              </Box>
            </Stack>
          ) : null}
        </Paper>
      )}

      <Snackbar
        open={feedback !== null}
        autoHideDuration={6000}
        onClose={() => setFeedback(null)}
        anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
        data-testid="vpd-feedback"
      >
        {feedback ? (
          <Alert
            severity={feedback.severity}
            onClose={() => setFeedback(null)}
            data-testid={`vpd-feedback-${feedback.severity}`}
          >
            {feedback.mensagem}
          </Alert>
        ) : undefined}
      </Snackbar>
    </Stack>
  )
}

/** Badge 'não parseável': parseable===false OU JSON inválido (verdictParseError). */
function verdictParseErrorFlag(detail: VerificacaoDetalhe | null): boolean {
  if (!detail) return false
  if (detail.verdictParseError === true) return true
  const verdict = detail.verdict
  if (verdict === null || verdict === undefined) return false
  return verdict.parseable === false
}
