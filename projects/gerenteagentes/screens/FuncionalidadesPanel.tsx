/**
 * FuncionalidadesPanel — painel de funcionalidades do Mapa de agentes (GF3, subtarefas 1 e 2).
 *
 * Lista as funcionalidades retornadas por `GET /gerenteagentes/funcionalidades`
 * (contrato GF2, payload camelCase vindo do drizzle): nome, status
 * ('em_andamento' | 'concluida'), syncState ('ok' | 'conflict') e o indicador
 * de deployAutorizado. O progresso do bloco ('N/M') é calculado client-side a
 * partir da prop `tasks`: total = tarefas com `funcionalidadeId` igual ao id da
 * funcionalidade; concluídas = subconjunto com status ∈ completed/verified/deployed.
 *
 * Ações da subtarefa 2 (consomem exclusivamente as rotas GF2 — nenhum backend
 * novo é chamado aqui):
 *  - Criação: `POST /gerenteagentes/funcionalidades` com `projectSlug` (slug do
 *    projeto gerenciado vindo da prop `projects`), `slug` kebab-case validado no
 *    client com a mesma regex do backend e `nome` obrigatório; 409/400 aparecem
 *    inline no formulário, que permanece aberto; sucesso recarrega a lista.
 *  - Toggle: `POST /gerenteagentes/funcionalidades/:id/toggle-deploy-autorizado`
 *    (body omitido — o backend usa o usuário do token). O estado exibido passa a
 *    ser o retornado pela API, incluindo autorizadoPor/autorizadoEm. Nenhuma
 *    pré-validação no front: desde a GF10 o backend valida as pré-condições do
 *    bloco ao autorizar e recusa com 400 (motivos canônicos legíveis), que
 *    aparece inline aqui; revogar nunca é bloqueado.
 *  - Vínculo: a lista de seleção vem de
 *    `GET /gerenteagentes/funcionalidades/:id/tarefas-disponiveis` (fonte
 *    única — tarefas DO projeto da funcionalidade, não-terminais; o filtro é
 *    do backend), mesclada com o resumo `tarefas_vinculadas` do payload da
 *    lista para que toda tarefa já vinculada apareça pré-marcada (inclusive
 *    em status terminal, com marcador '(vinculada)'). A seleção é aplicada
 *    em lote pela sequência das rotas existentes `POST`/`DELETE
 *    /gerenteagentes/funcionalidades/:id/tarefas/:taskId/vincular`. Sucesso
 *    dispara `onTaskLinked(taskId, funcionalidadeId)` para o pai atualizar o
 *    estado local da tarefa e o progresso 'N/M' recomputar. 404/400 inline
 *    no item. Falha da rota → fallback client-side a partir da prop `tasks`.
 *
 * Estados de tela: carregando (CircularProgress), vazio ('Nenhuma funcionalidade
 * criada ainda.' — sem erro/toast, aceite explícito da GF3) e falha de requisição
 * (aviso inline, sem derrubar o componente). Ações em voo desabilitam os controles
 * correspondentes (sem duplo clique).
 *
 * Ações da GF17 (subtarefa 6) — ambiente de testes por funcionalidade, apenas para
 * itens `em_andamento` (pré-condições são da API; nenhum negócio validado aqui):
 *  - `POST /gerenteagentes/funcionalidades/:id/ambiente` sobe o compose dedicado
 *    (resposta async: 'subindo'); `DELETE .../:id/ambiente` derruba.
 *  - Badge de estado: 'subindo'/'derrubando' com spinner, 'ativo' com link da
 *    `ambienteTesteUrl` abrindo em nova aba (link só aparece com url preenchida),
 *    'erro' com tooltip do motivo. Sem ambiente = nenhuma poluição visual (só o
 *    botão 'Subir ambiente').
 *  - Polling leve: `GET .../:id/ambiente` a cada 5s enquanto houver estado
 *    transitório ('subindo'/'derrubando'); para ao estado terminal ('ativo',
 *    'erro') ou quando o ambiente some (null). Falha do GET encerra o transitório
 *    com o motivo inline (sem loop infinito contra motor morto).
 *  - O estado inicial vem das colunas persistidas no payload da própria lista
 *    (`ambienteTesteStatus`/`ambienteTesteUrl`), sem requisição extra de bootstrap;
 *    itens já em 'erro' ganham um GET único para buscar o diagnóstico (`progresso`).
 *  - 400/404/503 exibidos inline com o motivo canônico traduzido (mesma treatment
 *    do 400 de autorização da GF10).
 *
 * Autocontido: nenhuma dependência de contexto global além da prop `request`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import {
  Alert, Box, Button, Checkbox, Chip, CircularProgress, Dialog, DialogActions, DialogContent,
  DialogContentText, DialogTitle,
  FormControl, FormControlLabel, IconButton, NativeSelect, Stack, Switch, TextField, Tooltip,
  Typography,
} from "@mui/material"
import {
  AddRounded, CloseRounded, DeleteRounded, LinkOffRounded,
  PauseRounded, PlayArrowRounded, SaveRounded,
} from "@mui/icons-material"

/** Mesma regra do backend (`criarFuncionalidade` no gerenteagentes.service.ts). */
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]*$/

/** Subconjunto de Task usado pelo painel (aceita o Task local do OperationMapScreen por estrutura). */
export interface Task {
  id: number
  titulo?: string
  status: string
  /** Vínculo com a funcionalidade — devolvido por /gerenteagentes/tarefas-com-status. */
  funcionalidadeId?: number | null
  /**
   * Projeto da tarefa (projetos_captados.id) — usado apenas no FALLBACK
   * client-side da lista de vínculo (quando a rota tarefas-disponiveis falha).
   * Campo aditivo: payloads antigos sem o campo seguem válidos.
   */
  projetoId?: number | null
}

/** GF17: estado persistido do ambiente de testes (colunas ambiente_teste_*). */
export type AmbienteTesteStatus = "subindo" | "ativo" | "derrubando" | "erro"

interface AmbienteEstadoUI {
  status: AmbienteTesteStatus | null
  url: string | null
  /** Diagnóstico do processo remoto ('erro'/transitórios); null = desconhecido. */
  progresso: string | null
}

/** Intervalo do polling de status do ambiente (aceite GF17: 5s, para ao terminal). */
const AMBIENTE_POLL_MS = 5000

/**
 * Motivos canônicos do motor (`AmbienteMotivo` em ambiente-teste-exec.ts) +
 * `motor_indisponivel` da API. A mensagem chega como `motivo — detalhe` (ou
 * `motor_indisponivel: <erro>`); `traduzErroAmbiente` torna legível mantendo o
 * detalhe técnico quando existir.
 */
const MOTIVOS_AMBIENTE: Record<string, string> = {
  flag_desligada: "Ambiente de testes desligado no motor",
  funcionalidade_nao_encontrada: "Funcionalidade não encontrada",
  funcionalidade_nao_em_andamento: "Ambiente de testes só existe para funcionalidades em andamento",
  ambiente_ja_ativo: "Esta funcionalidade já tem ambiente de testes",
  sem_ambiente: "Esta funcionalidade não tem ambiente de testes ativo",
  limite_ambientes: "Limite de ambientes de testes simultâneos atingido",
  sem_porta_livre: "Nenhuma porta livre no host para um novo ambiente",
  slug_invalido: "Slug inválido para ambiente de testes",
  branch_nao_resolvivel: "A branch da funcionalidade não pôde ser resolvida no repositório",
  execucao_remota_falhou: "Falha na execução remota do ambiente no host",
  motor_indisponivel: "Motor indisponível no momento",
}

function traduzErroAmbiente(mensagem: string): string {
  const match = mensagem.trim().match(/^([a-z][a-z0-9_]*)(?:\s+—|:)\s*([\s\S]*)$/)
  if (!match) {
    // Mensagem sem motivo canônico (ex.: 'HTTP 500 ...') — exibir como veio.
    const motivoSozinho = MOTIVOS_AMBIENTE[mensagem.trim()]
    return motivoSozinho ?? mensagem
  }
  const motivo = match[1]
  if (!motivo) return mensagem
  const traduzido = MOTIVOS_AMBIENTE[motivo]
  if (!traduzido) return mensagem
  const detalhe = match[2]?.trim()
  return detalhe ? `${traduzido} — ${detalhe}` : traduzido
}

/**
 * Tarefas da Funcionalidade (task-p2-1219, subtarefa 3): resumo aditivo das
 * tarefas vinculadas ao bloco, devolvido por `GET /gerenteagentes/funcionalidades`
 * (campo `tarefas_vinculadas` — shape fixo do backend: id, titulo e pausada).
 */
export interface FuncionalidadeTarefaVinculada {
  id: number
  titulo: string | null
  pausada: boolean
  /**
   * task-p2-1229: código externo da tarefa (`tarefas.external_id`, devolvido
   * pelo backend como `codigo`). Campo ADITIVO — payloads antigos sem o campo
   * continuam válidos; a linha cai no fallback `#<id>`.
   */
  codigo?: string | null
}

/** Linha do GET /gerenteagentes/funcionalidades (camelCase do drizzle — nunca snake_case no front). */
export interface Funcionalidade {
  id: number
  projectSlug: string
  slug: string
  nome: string
  descricao?: string | null
  baseBranch: string
  status: "em_andamento" | "concluida"
  syncState: "ok" | "conflict"
  lastSyncedBaseSha?: string | null
  deployAutorizado: boolean
  autorizadoPor?: string | null
  autorizadoEm?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  /** GF17: estado/url do ambiente de testes (a lista já traz as colunas). */
  ambienteTesteStatus?: AmbienteTesteStatus | null
  ambienteTesteUrl?: string | null
  /**
   * Tarefas da Funcionalidade (task-p2-1219, subtarefa 3): títulos das tarefas
   * vinculadas ao bloco (array vazio quando não há). Campo aditivo do contrato
   * §8.2 — ausente em payloads antigos é tratado como lista vazia.
   */
  tarefas_vinculadas?: FuncionalidadeTarefaVinculada[] | null
}

/** Função de requisição injetada (mesma assinatura do http.request da plataforma). */
export type FuncionalidadesRequest = <T>(
  method: string,
  path: string,
  options?: { query?: Record<string, string | number>; body?: unknown },
) => Promise<T>

/**
 * Projeto gerenciado (GET /gerenteagentes/projetos_captados). O payload da rota
 * inclui `slug`; telas legadas podem tipar projects sem slug — por isso o campo
 * é aceito como opcional aqui, e a criação exige slug presente para enviar
 * `projectSlug` (a opção fica desabilitada quando o projeto não tem slug).
 */
export interface FuncionalidadesProjeto {
  id: number
  nome: string
  slug?: string | null
}

export interface FuncionalidadesPanelProps {
  open: boolean
  onClose: () => void
  tasks: Task[]
  projects: FuncionalidadesProjeto[]
  /** Projeto gerenciado selecionado na tela; vazio/undefined lista todos. */
  managedProjectId?: number | ""
  request: FuncionalidadesRequest
  /**
   * Aviso ao pai após o vínculo em lote ser concluído (subtarefa task-p2-1311):
   * o pai atualiza o estado local (`funcionalidadeId` das tarefas vinculadas e
   * removidas) para o progresso 'N/M' recomputar imediatamente.
   */
  onTaskLinked?: (taskId: number, funcionalidadeId: number | null) => void
  /**
   * Tarefas da Funcionalidade (subtarefa 3): aviso ao pai após play/pause em
   * lote — o mapa re-sincroniza os status dos cards (pause/play mudam o
   * estado das tarefas vinculadas, não apenas do bloco).
   */
  onTasksChanged?: () => void
}

/**
 * Existe alguma tarefa não pausada no bloco? (task-p2-1219, subtarefa 3 —
 * deriva a ação play/pause espelhando o filtro do backend, §8.6.1 do
 * CONTRATOS_API: pula `paused_at != null` e terminais). O shape fixo de
 * `tarefas_vinculadas` ({ id, titulo, pausada }) não traz status nem
 * terminalStatus; o cross-check por status é feito no bloco via prop `tasks`
 * (mesma fonte do progresso 'N/M'): tarefa não pausada cujo status (quando
 * conhecido pela prop) não é final conta como ativa/não-terminal. Todas
 * pausadas — ou nenhuma visível pela prop — → botão PLAY.
 */
function temTarefaAtivaNaoTerminal(
  tarefas: ReadonlyArray<FuncionalidadeTarefaVinculada>,
  tasks: ReadonlyArray<Task>,
): boolean {
  return tarefas.some(tarefa => {
    if (tarefa.pausada) return false
    const status = tasks.find(task => task.id === tarefa.id)?.status
    if (status !== undefined && TAREFA_STATUS_FINAIS.has(status)) return false
    return true
  })
}

/** Status de tarefa que contam como concluídas no progresso do bloco. */
const BLOCK_DONE_STATUSES = new Set(["completed", "verified", "deployed"])

/**
 * Status finais/terminais de tarefa (espelho de `TASK_STATUS_FINAIS` em
 * src/shared/task-statuses.ts — o painel é autocontido e não importa do
 * shared). Usado para derivar a ação play/pause do bloco: botão mostra PAUSE
 * quando existe alguma tarefa não pausada e não terminal.
 */
const TAREFA_STATUS_FINAIS = new Set([
  "completed", "closed", "deployed", "cancelled", "failed", "finalizada", "deployada", "aborted",
])

/**
 * task-p2-1311 (correção): status que o FALLBACK client-side da lista de
 * vínculo exclui — espelho do filtro do backend (`listarTarefasDisponiveisParaFuncionalidade`:
 * terminais exceto `failed`, que continua disponível para vínculo). Só é usado
 * quando a rota `tarefas-disponiveis` falha; a fonte normal é a rota.
 */
const STATUS_TERMINAIS_DA_LISTA = new Set([
  "completed", "closed", "deployed", "cancelled", "finalizada", "deployada", "aborted",
])

interface BlocoProgresso {
  concluidas: number
  total: number
}

function calcularProgressoBloco(tasks: Task[], funcionalidadeId: number): BlocoProgresso {
  const vinculadas = tasks.filter(task => task.funcionalidadeId === funcionalidadeId)
  return {
    concluidas: vinculadas.filter(task => BLOCK_DONE_STATUSES.has(task.status)).length,
    total: vinculadas.length,
  }
}

/** 'HH:mm · DD/MM/YYYY' defensivo (autorizadoEm pode vir ausente/inválida). */
function formatarDataHora(valor?: string | null): string | null {
  if (!valor) return null
  const data = new Date(valor)
  if (Number.isNaN(data.getTime())) return null
  return data.toLocaleString("pt-BR", {
    day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
  })
}

function mensagemDeErro(err: unknown): string {
  return err instanceof Error && err.message
    ? err.message
    : "Não foi possível concluir a operação."
}

/**
 * task-p2-1238: limite de cards renderizados na lista padrão (as "5 primeiras"
 * do conjunto filtrado+ordenado; a seleção via combo adiciona no máximo 1).
 */
const LIMITE_ITENS_VISIVEIS = 5

/**
 * Chave de ordenação cronológica (mais novo primeiro): createdAt DESC; valores
 * null/ausentes/inválidos por último; empate por id DESC. A API devolve por id
 * ASC — a ordenação nova é client-side (escopo da subtarefa não muda backend).
 */
function compararMaisNovaPrimeiro(a: Funcionalidade, b: Funcionalidade): number {
  const tsA = a.createdAt ? Date.parse(a.createdAt) : NaN
  const tsB = b.createdAt ? Date.parse(b.createdAt) : NaN
  const aValido = !Number.isNaN(tsA)
  const bValido = !Number.isNaN(tsB)
  if (aValido && bValido && tsA !== tsB) return tsB - tsA
  if (aValido !== bValido) return aValido ? -1 : 1
  return b.id - a.id
}

/** Ordena cópia da lista pela regra "mais nova primeiro" (createdAt DESC, id DESC). */
function ordenarMaisNovaPrimeiro(lista: readonly Funcionalidade[]): Funcionalidade[] {
  return [...lista].sort(compararMaisNovaPrimeiro)
}

/**
 * task-p2-1229: traduz os 409 canônicos de exclusão/desvínculo para linguagem
 * clara. O backend envia `'<motivo> — <detalhe>'` (ex.: `funcionalidade_tem_
 * tarefas — ...`); o cliente pode envolver em `HTTP 409:` ou um corpo com
 * `code`. Cobre os três motivos do contrato e devolve a mensagem original
 * quando não há motivo reconhecido.
 */
function traduzErroExclusao(err: unknown): string {
  const bruto = mensagemDeErro(err)
  const motivo = bruto.match(/\b(funcionalidade_tem_tarefas|ambiente_teste_ativo|vinculo_inexistente)\b/)?.[1]
  if (!motivo) return bruto
  switch (motivo) {
    case "funcionalidade_tem_tarefas":
      return "A funcionalidade tem tarefas vinculadas."
    case "ambiente_teste_ativo":
      return "Ambiente de testes ativo — derrube antes de excluir."
    case "vinculo_inexistente":
      return "O vínculo não existe mais."
    default:
      return bruto
  }
}

interface ErrosFormulario {
  projeto?: string
  slug?: string
  nome?: string
}

/**
 * Tarefa exibida na lista de seleção da funcionalidade (subtarefa urgente
 * task-p2-1311, correção 2026-12-16): item devolvido por
 * `GET /gerenteagentes/funcionalidades/:id/tarefas-disponiveis` (payload
 * camelCase do backend — o filtro de projeto e de status terminal é do SERVIDOR,
 * pelo `funcionalidades.project_slug` × `task_runtime_facts.terminal_status`),
 * mesclado com o resumo `tarefas_vinculadas` do payload da lista para que TODA
 * tarefa já vinculada apareça pré-marcada — inclusive as em status terminal
 * (que a rota não devolve). `jaVinculada` marca o vínculo existente para o
 * marcador visual '(vinculada)'; `status` pode ser desconhecido no caso das
 * tarefas vindas só do resumo de vínculos.
 */
interface TarefaDisponivel {
  id: number
  titulo?: string | null
  status?: string | null
  /** Vínculo já existente (seed de `tarefas_vinculadas`) — marcador visual. */
  jaVinculada: boolean
}

/**
 * task-p2-1311 (correção): FALLBACK client-side da lista de vínculo — usada
 * apenas quando `GET .../:id/tarefas-disponiveis` falha (API antiga sem a rota
 * ou erro de rede). Deriva a lista da prop `tasks` com a mesma regra do
 * comportamento anterior à correção: tarefas não-terminais (exceto `failed`,
 * que continua disponível) do projeto da funcionalidade — ou do projeto em
 * exibição no mapa, quando há filtro `managedProjectId`. O resultado entra no
 * merge normal de `montarListaVinculo` (dedupe + pré-marcação das já
 * vinculadas preservadas — R3).
 */
function montarListaVinculoFallback(
  tasks: ReadonlyArray<Task>,
  projects: ReadonlyArray<FuncionalidadesProjeto>,
  funcionalidade: Funcionalidade,
  managedProjectId: number | "" | undefined,
): Array<Record<string, unknown>> {
  return tasks
    .filter(task => !STATUS_TERMINAIS_DA_LISTA.has(task.status))
    .filter(task => {
      if (managedProjectId !== undefined && managedProjectId !== "") {
        return String(task.projetoId) === String(managedProjectId)
      }
      const projeto = projects.find(candidate => candidate.slug === funcionalidade.projectSlug)
      return projeto !== undefined && String(task.projetoId) === String(projeto.id)
    })
    .map(task => ({
      id: task.id,
      titulo: task.titulo ?? null,
      status: task.status,
      funcionalidadeId: task.funcionalidadeId ?? null,
    }))
}

/**
 * task-p2-1311 (correção): busca as tarefas disponíveis para vínculo de uma
 * funcionalidade via `GET /gerenteagentes/funcionalidades/:id/tarefas-
 * disponiveis` — fonte ÚNICA da lista (o filtro por projeto é o
 * `funcionalidades.project_slug` resolvido pelo backend; o filtro do mapa
 * `managedProjectId` NÃO entra na query). Falha da rota devolve `null` — o
 * painel cai no fallback client-side a partir da prop `tasks` (defesa para
 * APIs antigas sem a rota) sem derrubar o painel.
 */
async function buscarTarefasDisponiveis(
  request: FuncionalidadesRequest,
  funcionalidadeId: number,
): Promise<Array<Record<string, unknown>> | null> {
  try {
    const corpo = await request<Array<Record<string, unknown>> | { items?: Array<Record<string, unknown>> }>(
      "GET",
      `/gerenteagentes/funcionalidades/${funcionalidadeId}/tarefas-disponiveis`,
    )
    const lista = Array.isArray(corpo) ? corpo : corpo?.items ?? []
    return lista.map(item => ({
      ...item,
      id: Number(item.id),
      titulo: (item.titulo as string | null | undefined) ?? null,
      status: (item.status as string | null | undefined) ?? null,
      funcionalidadeId: item.funcionalidadeId == null ? null : Number(item.funcionalidadeId),
    }))
  } catch {
    return null
  }
}

/**
 * task-p2-1311 (correção): mescla a resposta da rota com o resumo de vínculos
 * para montar a lista exibida. Regras: (1) itens da rota mantêm a ordem do
 * backend; (2) toda tarefa de `tarefas_vinculadas` entra na lista — quando a
 * rota não a devolve (vínculo em status terminal), entra do resumo com
 * `status: null` e `jaVinculada: true`; (3) dedupe por id. `jaVinculada` também
 * marca itens da rota cujo `funcionalidadeId` aponta para esta funcionalidade
 * (defesa para payloads que ainda trazem a tarefa no vínculo).
 */
function montarListaVinculo(
  disponiveis: ReadonlyArray<Record<string, unknown>> | null,
  vinculadas: ReadonlyArray<FuncionalidadeTarefaVinculada>,
  funcionalidadeId: number,
  /**
   * task-p2-1311 (correção): fallback client-side usado quando a rota devolve
   * `null` (falha) — a lista derivada da prop `tasks` é montada aqui e entra no
   * merge normal (dedupe + pré-marcação das vinculadas preservadas).
   */
  fallback?: () => ReadonlyArray<Record<string, unknown>>,
): TarefaDisponivel[] {
  const lista: TarefaDisponivel[] = []
  const vistos = new Set<number>()
  for (const item of disponiveis ?? fallback?.() ?? []) {
    const id = Number(item.id)
    if (!Number.isSafeInteger(id) || vistos.has(id)) continue
    vistos.add(id)
    const jaVinculada = Number(item.funcionalidadeId) === funcionalidadeId
    lista.push({ id, titulo: (item.titulo as string | null | undefined) ?? null, status: (item.status as string | null | undefined) ?? null, jaVinculada })
  }
  for (const tarefa of vinculadas) {
    const id = Number(tarefa.id)
    if (!Number.isSafeInteger(id) || vistos.has(id)) continue
    vistos.add(id)
    lista.push({ id, titulo: tarefa.titulo ?? null, status: null, jaVinculada: true })
  }
  return lista
}

/**
 * Painel de funcionalidades. Renderiza apenas quando `open`; ao abrir, busca a
 * lista via `request` e rebusca quando o filtro de projeto muda.
 */
export default function FuncionalidadesPanel({
  open,
  onClose,
  tasks,
  projects,
  managedProjectId,
  request,
  onTaskLinked,
  onTasksChanged,
}: FuncionalidadesPanelProps) {
  const [funcionalidades, setFuncionalidades] = useState<Funcionalidade[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [erro, setErro] = useState<string | null>(null)

  // --- task-p2-1238: filtro "Exibir concluídas" + limite de 5 + combo ---
  /** Checkbox 'Exibir concluídas' — default DESMARCADO (só 'em_andamento' visível). */
  const [exibirConcluidas, setExibirConcluidas] = useState(false)
  /** Seleção do combo de busca (id da funcionalidade anterior às 5 exibidas); '' = visão padrão. */
  const [filtroSelecao, setFiltroSelecao] = useState<number | null>(null)

  // --- formulário de criação ---
  const [formAberto, setFormAberto] = useState(false)
  const [formProjeto, setFormProjeto] = useState("") // slug do projeto gerenciado
  const [formSlug, setFormSlug] = useState("")
  const [formNome, setFormNome] = useState("")
  const [formDescricao, setFormDescricao] = useState("")
  const [formBaseBranch, setFormBaseBranch] = useState("")
  const [formErros, setFormErros] = useState<ErrosFormulario>({})
  const [formErroApi, setFormErroApi] = useState<string | null>(null)

  // --- ações por funcionalidade ---
  /** Chave da requisição em voo ('criar' | `toggle:<id>` | `salvar-vinculos:<id>`); bloqueia duplo clique. */
  const [emVoo, setEmVoo] = useState<string | null>(null)
  /** Erro inline (404/400/500) keyed por funcionalidade — toggle e vínculo. */
  const [erroAcao, setErroAcao] = useState<Record<number, string>>({})
  /**
   * Seleção da lista de tarefas por funcionalidade (subtarefa task-p2-1311):
   * conjunto de ids marcados no checkbox. Ao abrir/recarregar, é semeado com os
   * ids já vinculados (`tarefas_vinculadas`), então o painel já exibe as tarefas
   * relacionadas marcadas.
   */
  const [vinculoSelecao, setVinculoSelecao] = useState<Record<number, Set<number>>>({})
  /**
   * task-p2-1311 (correção): lista de tarefas por funcionalidade vinda de
   * `GET /gerenteagentes/funcionalidades/:id/tarefas-disponiveis` (fonte
   * ÚNICA da lista de vínculo). `null` = ainda não carregada; o painel só
   * renderiza a lista quando o carregamento terminou (sucesso ou fallback),
   * evitando piscar a lista derivada da prop `tasks` antes da resposta.
   */
  const [tarefasDisponiveisPorFuncionalidade, setTarefasDisponiveisPorFuncionalidade] = useState<Record<number, TarefaDisponivel[] | null> | null>(null)
  /**
   * Espelho síncrono do mapa acima — o closure de `carregar` lê o cache sem
   * depender do estado assíncrono (dedupe de buscas por funcionalidade).
   */
  const tarefasDisponiveisRef = useRef(tarefasDisponiveisPorFuncionalidade)
  useEffect(() => {
    tarefasDisponiveisRef.current = tarefasDisponiveisPorFuncionalidade
  }, [tarefasDisponiveisPorFuncionalidade])

  // --- exclusão de funcionalidade e desvínculo de tarefa (task-p2-1229) ---
  /**
   * Diálogo de confirmação de ação destrutiva: `excluir:<id>` (funcionalidade)
   * ou `desvincular:<id>:<taskId>`. Um por vez — a ação só roda no "Confirmar".
   */
  const [confirmacao, setConfirmacao] = useState<{
    tipo: "excluir" | "desvincular"
    funcionalidade: Funcionalidade
    taskId?: number
  } | null>(null)

  // --- ambiente de testes (GF17) ---
  /** Estado consolidado por funcionalidade (seed da lista + POST/DELETE/polling). */
  const [ambiente, setAmbiente] = useState<Record<number, AmbienteEstadoUI>>({})
  /** Erro inline (400/404/503) com motivo canônico traduzido, keyed por id. */
  const [ambienteErro, setAmbienteErro] = useState<Record<number, string>>({})
  /** Espelho para o setInterval ler o estado mais novo sem recriar o timer. */
  const ambienteRef = useRef(ambiente)
  useEffect(() => {
    ambienteRef.current = ambiente
  }, [ambiente])

  const limparErroAmbiente = useCallback((id: number) => {
    setAmbienteErro(prev => {
      if (!(id in prev)) return prev
      const proximo = { ...prev }
      delete proximo[id]
      return proximo
    })
  }, [])

  /**
   * GET .../:id/ambiente — atualiza o estado consolidado. Sucesso limpa o erro
   * inline; falha encerra o transitório (status null) com o motivo traduzido —
   * polling não pode virar loop infinito contra motor indisponível.
   */
  const consultarAmbientes = useCallback(async (ids: number[]) => {
    for (const id of ids) {
      try {
        const corpo = await request<{
          status?: AmbienteTesteStatus | null
          url?: string | null
          progresso?: string | null
        }>("GET", `/gerenteagentes/funcionalidades/${id}/ambiente`)
        const status = (corpo?.status ?? null) as AmbienteTesteStatus | null
        setAmbiente(prev => ({
          ...prev,
          [id]: { status, url: corpo?.url ?? null, progresso: corpo?.progresso ?? null },
        }))
        limparErroAmbiente(id)
      } catch (e) {
        setAmbiente(prev => ({ ...prev, [id]: { status: null, url: null, progresso: null } }))
        setAmbienteErro(prev => ({ ...prev, [id]: traduzErroAmbiente(mensagemDeErro(e)) }))
      }
    }
  }, [request, limparErroAmbiente])

  const carregar = useCallback(async () => {
    setLoading(true)
    setErro(null)
    try {
      // Anexa o filtro apenas quando há projeto gerenciado selecionado —
      // o backend resolve projetos_captados.id → slug; sem filtro, lista todas.
      const temFiltro = managedProjectId !== undefined && managedProjectId !== ""
      const result = await request<Funcionalidade[] | { items?: Funcionalidade[] }>(
        "GET",
        "/gerenteagentes/funcionalidades",
        temFiltro ? { query: { managedProjectId } } : undefined,
      )
      const lista = Array.isArray(result) ? result : result?.items ?? []
      setFuncionalidades(lista)
      // GF17: o payload da lista já traz ambienteTesteStatus/Url persistidos —
      // seed sem requisição extra. 'erro' ganha um GET único pelo diagnóstico
      // (progresso), pois a migration 0116 não guarda motivo na tabela.
      setAmbiente(prev => {
        const proximo = { ...prev }
        for (const item of lista) {
          proximo[item.id] = {
            status: item.ambienteTesteStatus ?? null,
            url: item.ambienteTesteUrl ?? null,
            progresso: null,
          }
        }
        return proximo
      })
      const comErro = lista
        .filter(item => item.status === "em_andamento" && item.ambienteTesteStatus === "erro")
        .map(item => item.id)
      if (comErro.length > 0) void consultarAmbientes(comErro)
      // Semear a seleção de checkboxes (subtarefa task-p2-1311): ao abrir o
      // painel as tarefas JÁ vinculadas à funcionalidade aparecem marcadas.
      setVinculoSelecao(prev => {
        const proximo = { ...prev }
        for (const item of lista) {
          proximo[item.id] = new Set((item.tarefas_vinculadas ?? []).map(tarefa => tarefa.id))
        }
        return proximo
      })
      // task-p2-1311 (correção): a lista de vínculo vem da rota
      // `GET .../:id/tarefas-disponiveis` (fonte única) — busca paralela com
      // dedupe por funcionalidade; o filtro de projeto/terminal é do backend
      // (funcionalidades.project_slug × task_runtime_facts.terminal_status) e
      // NÃO usa o filtro do mapa (`managedProjectId`) nem a prop `tasks`.
      // Cada funcionalidade é resolvida em paralelo: rota com sucesso → lista da
      // rota (mesclada com `tarefas_vinculadas`); rota falhando → fallback
      // client-side derivado da prop `tasks` (comportamento anterior preservado).
      const pendentes = lista.filter(item => !(item.id in (tarefasDisponiveisRef.current ?? {})))
      const resultados = await Promise.all(
        pendentes.map(async item => ([
          item.id,
          montarListaVinculo(
            await buscarTarefasDisponiveis(request, item.id),
            item.tarefas_vinculadas ?? [],
            item.id,
            () => montarListaVinculoFallback(tasks, projects, item, managedProjectId),
          ),
        ] as const)),
      )
      setTarefasDisponiveisPorFuncionalidade(prev => {
        const proximo = { ...(prev ?? {}) }
        for (const [id, listaTarefas] of resultados) proximo[id] = listaTarefas
        return proximo
      })
    } catch (e) {
      // Falha (401/500/rede) vira aviso inline; o componente continua montado.
      setFuncionalidades(null)
      setErro(e instanceof Error ? e.message : "Não foi possível carregar as funcionalidades.")
    } finally {
      setLoading(false)
    }
  }, [request, managedProjectId, consultarAmbientes])

  useEffect(() => {
    if (open) void carregar()
  }, [open, carregar])

  /**
   * GF17: polling leve enquanto houver ambiente em estado transitório
   * ('subindo'/'derrubando'). A dependência `ambiente` reavalia a cada
   * atualização: ao chegar em estado terminal ('ativo'/'erro'/null) o efeito
   * limpa o interval — 'para ao terminal' sem timer órfão.
   */
  useEffect(() => {
    if (!open) return undefined
    const transitorios = () => Object.entries(ambienteRef.current)
      .filter(([, estado]) => estado?.status === "subindo" || estado?.status === "derrubando")
      .map(([id]) => Number(id))
    if (transitorios().length === 0) return undefined
    const timer = setInterval(() => {
      const ids = transitorios()
      if (ids.length > 0) void consultarAmbientes(ids)
    }, AMBIENTE_POLL_MS)
    return () => clearInterval(timer)
  }, [open, ambiente, consultarAmbientes])

  const nomeProjeto = useCallback((slug: string) => (
    projects.find(project => project.slug === slug)?.nome ?? slug
  ), [projects])

  /**
   * task-p2-1238: conjuntos derivados do filtro + ordenação. `filtradas` já vem
   * mais nova primeiro (createdAt DESC, null/ausentes por último, id DESC no
   * empate); `visiveis` = as até 5 primeiras; `restantes` = as anteriores às 5
   * exibidas (o combo lista exatamente estas, já ordenadas).
   */
  const filtradas = useMemo(() => {
    const lista = funcionalidades ?? []
    const visiveis = exibirConcluidas
      ? lista
      : lista.filter(item => item.status === "em_andamento")
    return ordenarMaisNovaPrimeiro(visiveis)
  }, [funcionalidades, exibirConcluidas])
  const visiveis = useMemo(() => filtradas.slice(0, LIMITE_ITENS_VISIVEIS), [filtradas])
  const restantes = useMemo(() => filtradas.slice(LIMITE_ITENS_VISIVEIS), [filtradas])

  /**
   * task-p2-1238: item exibido adicional quando o combo seleciona uma opção
   * anterior às 5; a seleção é revalidada a cada recarga do conjunto — se o
   * item sumir ou ficar filtrado (checkbox mudou), a seleção é limpa.
   */
  const selecionado = useMemo(() => {
    if (filtroSelecao === null) return null
    const encontrado = filtradas.find(item => item.id === filtroSelecao) ?? null
    if (!encontrado) return null
    return encontrado
  }, [filtradas, filtroSelecao])

  // Revalidação (após recarga da lista ou troca do checkbox): seleção que não
  // existe mais ou ficou filtrada é limpa automaticamente.
  useEffect(() => {
    if (filtroSelecao === null) return
    if (!filtradas.some(item => item.id === filtroSelecao)) setFiltroSelecao(null)
  }, [filtradas, filtroSelecao])

  /** Cards renderizados: as 5 primeiras + o selecionado via combo (após as 5). */
  const itensRenderizados = useMemo(() => {
    if (selecionado === null) return visiveis
    if (visiveis.some(item => item.id === selecionado.id)) return visiveis
    return [...visiveis, selecionado]
  }, [visiveis, selecionado])

  /**
   * task-p2-1238: o filtro escondeu tudo mas existem concluídas ocultas →
   * mensagem específica (a lista original não está vazia).
   */
  const temConcluidasOcultas = useMemo(() => {
    const lista = funcionalidades ?? []
    return filtradas.length === 0 && lista.some(item => item.status === "concluida")
  }, [funcionalidades, filtradas])

  /** Trocar o checkbox reseta a seleção do combo (escopo do filtro muda). */
  const alternarExibirConcluidas = useCallback(() => {
    setFiltroSelecao(null)
    setExibirConcluidas(prev => !prev)
  }, [])

  const fecharFormulario = useCallback(() => {
    setFormAberto(false)
    setFormErros({})
    setFormErroApi(null)
  }, [])

  /** POST /gerenteagentes/funcionalidades — validação client com a mesma regex do backend. */
  const submeterCriacao = useCallback(async (event: FormEvent) => {
    event.preventDefault()
    if (emVoo !== null) return

    const erros: ErrosFormulario = {}
    if (!formProjeto) erros.projeto = "Selecione o projeto."
    const slug = formSlug.trim()
    if (!slug) erros.slug = "Informe o slug."
    else if (!SLUG_REGEX.test(slug)) erros.slug = "slug deve ser kebab-case (letras minúsculas, números e hífen)"
    if (!formNome.trim()) erros.nome = "Informe o nome."
    setFormErros(erros)
    if (Object.keys(erros).length > 0) return

    setEmVoo("criar")
    setFormErroApi(null)
    try {
      const body: Record<string, unknown> = { projectSlug: formProjeto, slug, nome: formNome.trim() }
      const descricao = formDescricao.trim()
      if (descricao) body.descricao = descricao
      const baseBranch = formBaseBranch.trim()
      if (baseBranch) body.baseBranch = baseBranch
      await request("POST", "/gerenteagentes/funcionalidades", { body })
      // Sucesso: fecha o formulário, limpa campos e recarrega a lista.
      setFormAberto(false)
      setFormProjeto("")
      setFormSlug("")
      setFormNome("")
      setFormDescricao("")
      setFormBaseBranch("")
      await carregar()
    } catch (e) {
      // 409 (slug duplicado) / 400: mensagem inline, formulário continua aberto.
      setFormErroApi(mensagemDeErro(e))
    } finally {
      setEmVoo(null)
    }
  }, [emVoo, formProjeto, formSlug, formNome, formDescricao, formBaseBranch, request, carregar])

  /** POST toggle-deploy-autorizado — o estado exibido passa a ser o retornado pela API. */
  const alternarDeployAutorizado = useCallback(async (funcionalidade: Funcionalidade) => {
    if (emVoo !== null) return
    setEmVoo(`toggle:${funcionalidade.id}`)
    setErroAcao(prev => {
      if (!(funcionalidade.id in prev)) return prev
      const proximo = { ...prev }
      delete proximo[funcionalidade.id]
      return proximo
    })
    try {
      // Body omitido: o backend usa o usuário do token (autorizadoPor).
      const atualizada = await request<Partial<Funcionalidade>>(
        "POST",
        `/gerenteagentes/funcionalidades/${funcionalidade.id}/toggle-deploy-autorizado`,
      )
      setFuncionalidades(prev => (prev ?? []).map(item => (
        item.id === funcionalidade.id ? { ...item, ...atualizada } : item
      )))
    } catch (e) {
      setErroAcao(prev => ({ ...prev, [funcionalidade.id]: mensagemDeErro(e) }))
    } finally {
      setEmVoo(null)
    }
  }, [emVoo, request])

  /**
   * POST .../:id/ambiente — sobe o ambiente dedicado. Guarda contra duplo envio:
   * `emVoo` + estado transitório/ativo (botão também fica desabilitado aqui).
   * Resposta é async: o badge entra em 'subindo' e o polling confirma o resto.
   */
  const subirAmbiente = useCallback(async (funcionalidade: Funcionalidade) => {
    if (emVoo !== null) return
    const atual = ambiente[funcionalidade.id]?.status
    if (atual === "subindo" || atual === "ativo" || atual === "derrubando") return
    setEmVoo(`subir-ambiente:${funcionalidade.id}`)
    limparErroAmbiente(funcionalidade.id)
    try {
      await request("POST", `/gerenteagentes/funcionalidades/${funcionalidade.id}/ambiente`)
      setAmbiente(prev => ({
        ...prev,
        [funcionalidade.id]: { status: "subindo", url: null, progresso: null },
      }))
    } catch (e) {
      // 400 com motivo canônico (flag_desligada, ambiente_ja_ativo, limite...) —
      // mesma treatment do 400 de autorização da GF10: inline no item, traduzido.
      setAmbienteErro(prev => ({ ...prev, [funcionalidade.id]: traduzErroAmbiente(mensagemDeErro(e)) }))
    } finally {
      setEmVoo(null)
    }
  }, [emVoo, ambiente, request, limparErroAmbiente])

  /** DELETE .../:id/ambiente — derruba o ambiente; 'derrubando' até o GET confirmar null. */
  const derrubarAmbiente = useCallback(async (funcionalidade: Funcionalidade) => {
    if (emVoo !== null) return
    setEmVoo(`derrubar-ambiente:${funcionalidade.id}`)
    limparErroAmbiente(funcionalidade.id)
    try {
      await request("DELETE", `/gerenteagentes/funcionalidades/${funcionalidade.id}/ambiente`)
      setAmbiente(prev => ({
        ...prev,
        [funcionalidade.id]: {
          status: "derrubando",
          url: prev[funcionalidade.id]?.url ?? null,
          progresso: null,
        },
      }))
    } catch (e) {
      setAmbienteErro(prev => ({ ...prev, [funcionalidade.id]: traduzErroAmbiente(mensagemDeErro(e)) }))
    } finally {
      setEmVoo(null)
    }
  }, [emVoo, request, limparErroAmbiente])

  /**
   * POST vincular em lote (subtarefa task-p2-1311): aplica a seleção de
   * checkboxes da funcionalidade — vincula as marcadas que ainda não estão
   * vinculadas e desvincula as desmarcadas que estavam. Sequência de chamadas
   * POST/DELETE na rota existente (nenhuma rota nova é criada no backend);
   * erros de requisição individual não interrompem as demais e viram aviso
   * inline. Sucesso avisa o pai (onTaskLinked) para o progresso recomputar.
   */
  const salvarVinculos = useCallback(async (funcionalidade: Funcionalidade) => {
    if (emVoo !== null) return
    const selecionados = vinculoSelecao[funcionalidade.id] ?? new Set<number>()
    const vinculadosIds = new Set((funcionalidade.tarefas_vinculadas ?? []).map(tarefa => tarefa.id))
    const paraVincular = [...selecionados].filter(id => !vinculadosIds.has(id))
    const paraDesvincular = [...vinculadosIds].filter(id => !selecionados.has(id))
    if (paraVincular.length === 0 && paraDesvincular.length === 0) return
    setEmVoo(`salvar-vinculos:${funcionalidade.id}`)
    setErroAcao(prev => {
      if (!(funcionalidade.id in prev)) return prev
      const proximo = { ...prev }
      delete proximo[funcionalidade.id]
      return proximo
    })
    const avisos: string[] = []
    try {
      for (const taskId of paraVincular) {
        try {
          await request(
            "POST",
            `/gerenteagentes/funcionalidades/${funcionalidade.id}/tarefas/${taskId}/vincular`,
          )
          onTaskLinked?.(taskId, funcionalidade.id)
        } catch (e) {
          avisos.push(`Tarefa ${taskId}: ${mensagemDeErro(e)}`)
        }
      }
      for (const taskId of paraDesvincular) {
        try {
          await request(
            "DELETE",
            `/gerenteagentes/funcionalidades/${funcionalidade.id}/tarefas/${taskId}/vincular`,
          )
          onTaskLinked?.(taskId, null)
        } catch (e) {
          avisos.push(`Tarefa ${taskId}: ${mensagemDeErro(e)}`)
        }
      }
      if (avisos.length > 0) {
        setErroAcao(prev => ({ ...prev, [funcionalidade.id]: avisos.join(" · ") }))
      }
      // Recarrega a lista para refletir os vínculos aplicados (tarefas do bloco).
      await carregar()
    } finally {
      setEmVoo(null)
    }
  }, [emVoo, vinculoSelecao, request, onTaskLinked, carregar])

  /**
   * Tarefas da Funcionalidade (subtarefa 3): play/pause em lote do bloco.
   * Deriva a ação de `tarefas_vinculadas` — existe alguma tarefa não pausada
   * e não terminal? → PAUSE (`POST .../:id/pause`); caso contrário PLAY
   * (`POST .../:id/play`). Sem tarefas vinculadas o botão fica desabilitado
   * (decisão do analista; o backend também ignoraria o lote). Após a resposta
   * recarrega a lista (`carregar`) para refletir os novos estados pausados e
   * avisa o pai via `onTasksChanged` (o mapa re-sincroniza os status).
   * Erro da API vira mensagem inline no card (chave `playpause:<id>` em
   * `emVoo` + `erroAcao`) sem derrubar o painel.
   */
  const alternarPlayPauseTarefas = useCallback(async (funcionalidade: Funcionalidade) => {
    if (emVoo !== null) return
    const vinculadas = funcionalidade.tarefas_vinculadas ?? []
    if (vinculadas.length === 0) return
    const acao: "pause" | "play" = temTarefaAtivaNaoTerminal(vinculadas, tasks) ? "pause" : "play"
    setEmVoo(`playpause:${funcionalidade.id}`)
    setErroAcao(prev => {
      if (!(funcionalidade.id in prev)) return prev
      const proximo = { ...prev }
      delete proximo[funcionalidade.id]
      return proximo
    })
    try {
      await request("POST", `/gerenteagentes/funcionalidades/${funcionalidade.id}/${acao}`)
      // Re-sincroniza o painel (novos estados pausados vêm do GET) e avisa o pai.
      await carregar()
      onTasksChanged?.()
    } catch (e) {
      setErroAcao(prev => ({ ...prev, [funcionalidade.id]: mensagemDeErro(e) }))
    } finally {
      setEmVoo(null)
    }
  }, [emVoo, request, carregar, onTasksChanged, tasks])

  /**
   * task-p2-1229: exclusão física da funcionalidade — DELETE
   * `/gerenteagentes/funcionalidades/:id`. Só é chamada a partir do diálogo de
   * confirmação (`confirmacao.tipo === 'excluir'`); sucesso recarrega a lista
   * (`carregar`) para o card sumir sem reload da página. Falha vira mensagem
   * inline no card (`erroAcao`), com os 409 canônicos traduzidos — o card
   * permanece montado.
   */
  const excluirFuncionalidade = useCallback(async (funcionalidade: Funcionalidade) => {
    if (emVoo !== null) return
    setEmVoo(`excluir:${funcionalidade.id}`)
    setErroAcao(prev => {
      if (!(funcionalidade.id in prev)) return prev
      const proximo = { ...prev }
      delete proximo[funcionalidade.id]
      return proximo
    })
    try {
      await request("DELETE", `/gerenteagentes/funcionalidades/${funcionalidade.id}`)
      await carregar()
    } catch (e) {
      setErroAcao(prev => ({ ...prev, [funcionalidade.id]: traduzErroExclusao(e) }))
    } finally {
      setEmVoo(null)
    }
  }, [emVoo, request, carregar])

  /**
   * task-p2-1229: desvínculo de UMA tarefa do bloco — DELETE
   * `/gerenteagentes/funcionalidades/:id/tarefas/:taskId/vincular`. Só remove o
   * vínculo (a tarefa continua existindo); sucesso recarrega a lista para o
   * sumiir da linha sem reload. 409 `vinculo_inexistente` vira inline traduzido.
   */
  const desvincularTarefa = useCallback(async (funcionalidade: Funcionalidade, taskId: number) => {
    if (emVoo !== null) return
    setEmVoo(`desvincular:${funcionalidade.id}:${taskId}`)
    setErroAcao(prev => {
      if (!(funcionalidade.id in prev)) return prev
      const proximo = { ...prev }
      delete proximo[funcionalidade.id]
      return proximo
    })
    try {
      await request(
        "DELETE",
        `/gerenteagentes/funcionalidades/${funcionalidade.id}/tarefas/${taskId}/vincular`,
      )
      await carregar()
    } catch (e) {
      setErroAcao(prev => ({ ...prev, [funcionalidade.id]: traduzErroExclusao(e) }))
    } finally {
      setEmVoo(null)
    }
  }, [emVoo, request, carregar])

  if (!open) return null

  const vazia = !loading && erro === null && funcionalidades !== null && funcionalidades.length === 0
  /** task-p2-1238: lista não vazia, mas o filtro esconde tudo (há concluídas ocultas). */
  const filtroVazio = !loading && erro === null && !vazia && filtradas.length === 0 && temConcluidasOcultas
  const ocupada = emVoo !== null

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="sm"
      fullWidth
      data-testid="funcionalidades-panel"
    >
      <DialogTitle sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <Typography variant="h6" component="span">Funcionalidades</Typography>
        <IconButton onClick={onClose} aria-label="Fechar painel de funcionalidades" size="small">
          <CloseRounded />
        </IconButton>
      </DialogTitle>
      <DialogContent dividers>
        {/* ---- criação (subtarefa 2) ---- */}
        {!loading && (
          <Box sx={{ mb: 1 }}>
            {formAberto ? (
              <Box
                component="form"
                onSubmit={submeterCriacao}
                data-testid="funcionalidade-form"
                sx={{
                  border: theme => `1px solid ${theme.palette.divider}`,
                  borderRadius: 1,
                  p: 1.5,
                }}
              >
                <Typography variant="subtitle2" sx={{ mb: 1 }}>Nova funcionalidade</Typography>
                <Stack spacing={1.25}>
                  <FormControl size="small" fullWidth error={Boolean(formErros.projeto)}>
                    <Typography variant="caption" color="text.secondary" sx={{ px: 0.5, pt: 0.5 }}>
                      Projeto
                    </Typography>
                    <NativeSelect
                      value={formProjeto}
                      data-testid="funcionalidade-form-projeto"
                      inputProps={{ "aria-label": "Projeto da funcionalidade" }}
                      disabled={ocupada}
                      onChange={event => {
                        setFormProjeto(String(event.target.value))
                        setFormErros(prev => ({ ...prev, projeto: undefined }))
                      }}
                    >
                      <option value="">Selecione o projeto…</option>
                      {projects.map(project => (
                        <option key={project.id} value={project.slug ?? ""} disabled={!project.slug}>
                          {project.nome}
                        </option>
                      ))}
                    </NativeSelect>
                    {formErros.projeto && (
                      <Typography variant="caption" color="error" data-testid="funcionalidade-form-erro-projeto">
                        {formErros.projeto}
                      </Typography>
                    )}
                  </FormControl>

                  <TextField
                    size="small"
                    label="Slug (kebab-case)"
                    placeholder="relatorio-mensal"
                    value={formSlug}
                    data-testid="funcionalidade-form-slug"
                    error={Boolean(formErros.slug)}
                    helperText={formErros.slug}
                    disabled={ocupada}
                    onChange={event => {
                      setFormSlug(event.target.value)
                      setFormErros(prev => ({ ...prev, slug: undefined }))
                    }}
                  />

                  <TextField
                    size="small"
                    label="Nome"
                    required
                    value={formNome}
                    data-testid="funcionalidade-form-nome"
                    error={Boolean(formErros.nome)}
                    helperText={formErros.nome}
                    disabled={ocupada}
                    onChange={event => {
                      setFormNome(event.target.value)
                      setFormErros(prev => ({ ...prev, nome: undefined }))
                    }}
                  />

                  <TextField
                    size="small"
                    label="Descrição (opcional)"
                    multiline
                    minRows={2}
                    value={formDescricao}
                    data-testid="funcionalidade-form-descricao"
                    disabled={ocupada}
                    onChange={event => setFormDescricao(event.target.value)}
                  />

                  <TextField
                    size="small"
                    label="Branch base (opcional)"
                    placeholder="base-desenvolvimento"
                    value={formBaseBranch}
                    data-testid="funcionalidade-form-basebranch"
                    disabled={ocupada}
                    onChange={event => setFormBaseBranch(event.target.value)}
                  />

                  {formErroApi !== null && (
                    <Alert severity="error" data-testid="funcionalidade-form-erro">
                      {formErroApi}
                    </Alert>
                  )}

                  <Stack direction="row" spacing={1} justifyContent="flex-end">
                    <Button size="small" onClick={fecharFormulario} disabled={ocupada}>
                      Cancelar
                    </Button>
                    <Button
                      type="submit"
                      size="small"
                      variant="contained"
                      disabled={ocupada}
                      data-testid="funcionalidade-form-submit"
                    >
                      Criar
                    </Button>
                  </Stack>
                </Stack>
              </Box>
            ) : (
              <Button
                size="small"
                variant="outlined"
                startIcon={<AddRounded />}
                onClick={() => {
                  setFormErroApi(null)
                  setFormErros({})
                  setFormAberto(true)
                }}
                data-testid="funcionalidades-nova-botao"
              >
                Nova funcionalidade
              </Button>
            )}
          </Box>
        )}

        {loading && (
          <Stack direction="row" spacing={1.5} alignItems="center" sx={{ py: 2 }} data-testid="funcionalidades-loading">
            <CircularProgress size={20} />
            <Typography variant="body2" color="text.secondary">Carregando funcionalidades…</Typography>
          </Stack>
        )}

        {erro !== null && !loading && (
          <Alert severity="warning" sx={{ mb: 1 }} data-testid="funcionalidades-erro">
            Não foi possível carregar as funcionalidades. {erro}
          </Alert>
        )}

        {vazia && (
          <Typography variant="body2" color="text.secondary" data-testid="funcionalidades-vazio">
            Nenhuma funcionalidade criada ainda.
          </Typography>
        )}

        {filtroVazio && (
          <Typography variant="body2" color="text.secondary" data-testid="funcionalidades-filtro-vazio">
            Nenhuma funcionalidade em andamento. Marque "Exibir concluídas" para ver as concluídas.
          </Typography>
        )}

        {/* ---- task-p2-1238: controles de filtro (checkbox 'Exibir concluídas') ---- */}
        {!loading && erro === null && funcionalidades !== null && funcionalidades.length > 0 && (
          <FormControlLabel
            data-testid="funcionalidades-exibir-concluidas"
            control={
              <Switch
                size="small"
                checked={exibirConcluidas}
                onChange={alternarExibirConcluidas}
              />
            }
            label={
              <Typography variant="body2" color="text.secondary">Exibir concluídas</Typography>
            }
            sx={{ mb: 1 }}
          />
        )}

        {/* ---- task-p2-1238: combo de filtro das anteriores às 5 exibidas ---- */}
        {!loading && erro === null && restantes.length > 0 && (
          <FormControl size="small" fullWidth sx={{ mb: 1 }}>
            <Typography variant="caption" color="text.secondary" sx={{ px: 0.5, pt: 0.5 }}>
              Buscar nas anteriores às 5 exibidas
            </Typography>
            <NativeSelect
              value={filtroSelecao === null ? "" : String(filtroSelecao)}
              data-testid="funcionalidades-filtro-combo"
              inputProps={{ "aria-label": "Funcionalidades anteriores às cinco exibidas" }}
              onChange={event => {
                const valor = event.target.value
                setFiltroSelecao(valor === "" ? null : Number(valor))
              }}
            >
              <option value="">Selecione…</option>
              {restantes.map(item => (
                <option key={item.id} value={String(item.id)}>
                  {item.nome}
                </option>
              ))}
            </NativeSelect>
          </FormControl>
        )}

        {!loading && itensRenderizados.length > 0 && (
          <Stack spacing={1}>
            {itensRenderizados.map(funcionalidade => {
              const progresso = calcularProgressoBloco(tasks, funcionalidade.id)
              // task-p2-1311 (correção): a lista de vínculo vem da rota
              // `GET /gerenteagentes/funcionalidades/:id/tarefas-disponiveis`
              // (fonte única — filtro de projeto/terminal é do servidor) mesclada
              // com o resumo `tarefas_vinculadas` (toda tarefa já vinculada
              // aparece pré-marcada, inclusive em status terminal). Enquanto a
              // busca não termina, nada é renderizado (sem piscar a lista
              // derivada da prop `tasks`).
              const tarefasDisponiveis = tarefasDisponiveisPorFuncionalidade?.[funcionalidade.id] ?? null
              const vincularEmVoo = emVoo === `salvar-vinculos:${funcionalidade.id}`
              const autorizadoEmFormatado = formatarDataHora(funcionalidade.autorizadoEm)
              // GF17: ambiente de testes só faz sentido em funcionalidade em_andamento.
              const estadoAmbiente = ambiente[funcionalidade.id] ?? null
              const statusAmbiente = funcionalidade.status === "em_andamento"
                ? (estadoAmbiente?.status ?? null)
                : null
              const ambienteOcupado = statusAmbiente === "subindo"
                || statusAmbiente === "ativo"
                || statusAmbiente === "derrubando"
              const motivoAmbienteErro = estadoAmbiente?.progresso
                ?? ambienteErro[funcionalidade.id]
                ?? "Motivo indisponível — derrube e suba novamente"
              const erroAmbiente = ambienteErro[funcionalidade.id]
              // Tarefas da Funcionalidade (subtarefa 3): resumo do bloco e ação
              // play/pause derivada dele (`tarefas_vinculadas` + cross-check de
              // status pela prop `tasks`).
              const tarefasVinculadas = funcionalidade.tarefas_vinculadas ?? []
              const temAtiva = temTarefaAtivaNaoTerminal(tarefasVinculadas, tasks)
              return (
                <Box
                  key={funcionalidade.id}
                  data-testid="funcionalidade-item"
                  data-filtrada-selecionada={selecionado !== null && selecionado.id === funcionalidade.id ? "true" : undefined}
                  sx={{
                    border: theme => `1px solid ${theme.palette.divider}`,
                    borderRadius: 1,
                    px: 1.5,
                    py: 1,
                  }}
                >
                  <Stack direction="row" spacing={1} alignItems="center" justifyContent="space-between">
                    <Typography variant="subtitle2" noWrap title={funcionalidade.nome}>
                      {funcionalidade.nome}
                    </Typography>
                    <Stack direction="row" spacing={0.5} alignItems="center">
                      {/* task-p2-1229: excluir funcionalidade — botão destrutivo, só
                          aparece quando NÃO há tarefas vinculadas (o backend também
                          recusa com 409 `funcionalidade_tem_tarefas`). */}
                      {tarefasVinculadas.length === 0 && (
                        <IconButton
                          size="small"
                          color="error"
                          onClick={() => setConfirmacao({ tipo: "excluir", funcionalidade })}
                          disabled={ocupada}
                          aria-label={`Excluir funcionalidade ${funcionalidade.nome}`}
                          data-testid="funcionalidade-excluir-btn"
                        >
                          <DeleteRounded />
                        </IconButton>
                      )}
                      <IconButton
                        size="small"
                        onClick={() => void alternarPlayPauseTarefas(funcionalidade)}
                        disabled={ocupada || tarefasVinculadas.length === 0}
                        aria-label={temAtiva
                          ? `Pausar tarefas da funcionalidade ${funcionalidade.nome}`
                          : `Retomar tarefas da funcionalidade ${funcionalidade.nome}`}
                        title={temAtiva ? "Pausar tarefas do bloco" : "Retomar tarefas do bloco"}
                        data-testid="funcionalidade-play-pause"
                      >
                        {temAtiva ? <PauseRounded /> : <PlayArrowRounded />}
                      </IconButton>
                      <Typography variant="body2" color="text.secondary" data-testid="funcionalidade-progresso">
                        {progresso.concluidas}/{progresso.total}
                      </Typography>
                    </Stack>
                  </Stack>
                  <Typography variant="caption" color="text.secondary" display="block" noWrap>
                    {nomeProjeto(funcionalidade.projectSlug)} · feat/{funcionalidade.slug}
                  </Typography>
                  <Stack direction="row" spacing={0.75} useFlexGap sx={{ mt: 0.5, flexWrap: "wrap" }}>
                    <Chip
                      size="small"
                      label={funcionalidade.status === "concluida" ? "Concluída" : "Em andamento"}
                      color={funcionalidade.status === "concluida" ? "success" : "default"}
                      data-testid="funcionalidade-status"
                    />
                    <Chip
                      size="small"
                      label={funcionalidade.syncState === "conflict" ? "Sync em conflito" : "Sync ok"}
                      color={funcionalidade.syncState === "conflict" ? "error" : "info"}
                      variant="outlined"
                      data-testid="funcionalidade-sync"
                    />
                    <Chip
                      size="small"
                      label={funcionalidade.deployAutorizado ? "Deploy autorizado" : "Deploy não autorizado"}
                      color={funcionalidade.deployAutorizado ? "primary" : "default"}
                      variant="outlined"
                      data-testid="funcionalidade-deploy"
                    />
                  </Stack>

                  {funcionalidade.deployAutorizado && (funcionalidade.autorizadoPor || autorizadoEmFormatado) && (
                    <Typography variant="caption" color="text.secondary" display="block" data-testid="funcionalidade-autorizacao">
                      Autorizado por {funcionalidade.autorizadoPor ?? "?"}
                      {autorizadoEmFormatado ? ` em ${autorizadoEmFormatado}` : ""}
                    </Typography>
                  )}

                  {/* ---- ações (subtarefa 2): toggle + vínculo ---- */}
                  <Stack
                    direction="row"
                    spacing={1}
                    alignItems="center"
                    useFlexGap
                    sx={{ mt: 0.75, flexWrap: "wrap" }}
                  >
                    <Stack direction="row" spacing={0.5} alignItems="center">
                      <Switch
                        size="small"
                        checked={funcionalidade.deployAutorizado}
                        onChange={() => void alternarDeployAutorizado(funcionalidade)}
                        disabled={ocupada}
                        aria-label={`Alternar autorização de deploy de ${funcionalidade.nome}`}
                        data-testid="funcionalidade-toggle-deploy"
                      />
                      <Typography variant="caption" color="text.secondary">Deploy</Typography>
                    </Stack>

                    {tarefasDisponiveis !== null && tarefasDisponiveis.length > 0 ? (
                      <Stack sx={{ width: "100%" }} spacing={0.5}>
                        <Typography variant="caption" color="text.secondary">
                          Tarefas do projeto — marque para vincular à funcionalidade:
                        </Typography>
                        <Box
                          sx={{
                            maxHeight: 180,
                            overflowY: "auto",
                            border: theme => `1px solid ${theme.palette.divider}`,
                            borderRadius: 1,
                            px: 0.5,
                          }}
                          data-testid="funcionalidade-vinculo-lista"
                        >
                          {tarefasDisponiveis.map(task => {
                            // task-p2-1311: a seleção SEMEADA vem de
                            // `tarefas_vinculadas` do payload (o merge da lista
                            // já marca as vinculadas em status terminal);
                            // `jaVinculada` (seed do merge ou `funcionalidadeId`
                            // da própria rota) e a defesa via prop `tasks` mantêm
                            // o vínculo visível mesmo sem o resumo do bloco.
                            const selecionados = vinculoSelecao[funcionalidade.id] ?? new Set<number>()
                            const marcado = selecionados.has(task.id)
                              || task.jaVinculada
                              || tasks.some(tarefa => tarefa.id === task.id && tarefa.funcionalidadeId === funcionalidade.id)
                            return (
                              <FormControlLabel
                                key={task.id}
                                control={
                                  <Checkbox
                                    size="small"
                                    checked={marcado}
                                    disabled={ocupada}
                                    inputProps={{
                                      "aria-label": `Vincular tarefa ${task.id} à funcionalidade ${funcionalidade.nome}`,
                                      "data-testid": `funcionalidade-vinculo-checkbox-${task.id}`,
                                    }}
                                    onChange={event => setVinculoSelecao(prev => {
                                      const atual = new Set(prev[funcionalidade.id] ?? [])
                                      if (event.target.checked) atual.add(task.id)
                                      else atual.delete(task.id)
                                      return { ...prev, [funcionalidade.id]: atual }
                                    })}
                                  />
                                }
                                label={
                                  <Typography variant="body2" noWrap title={task.titulo ?? `Tarefa ${task.id}`}>
                                    #{task.id} {task.titulo ?? `Tarefa ${task.id}`}
                                    {task.status ? ` (${task.status})` : ""}
                                    {task.jaVinculada ? " (vinculada)" : ""}
                                  </Typography>
                                }
                                data-testid={`funcionalidade-vinculo-item-${task.id}`}
                              />
                            )
                          })}
                        </Box>
                        <Button
                          size="small"
                          variant="outlined"
                          startIcon={<SaveRounded />}
                          disabled={ocupada}
                          onClick={() => void salvarVinculos(funcionalidade)}
                          data-testid="funcionalidade-vinculo-botao"
                        >
                          {vincularEmVoo ? "Salvando…" : "Salvar vínculos"}
                        </Button>
                      </Stack>
                    ) : tarefasDisponiveis === null ? null : (
                      <Typography variant="caption" color="text.secondary">
                        Nenhuma tarefa disponível para vincular.
                      </Typography>
                    )}
                  </Stack>

                  {/* ---- ambiente de testes (GF17 subtarefa 6) ---- */}
                  {funcionalidade.status === "em_andamento" && (
                    <Stack
                      direction="row"
                      spacing={1}
                      alignItems="center"
                      useFlexGap
                      sx={{ mt: 0.75, flexWrap: "wrap" }}
                    >
                      <Button
                        size="small"
                        variant="outlined"
                        onClick={() => void subirAmbiente(funcionalidade)}
                        disabled={ocupada || ambienteOcupado}
                        data-testid="funcionalidade-ambiente-subir"
                      >
                        Subir ambiente
                      </Button>

                      {(statusAmbiente === "subindo" || statusAmbiente === "derrubando") && (
                        <Chip
                          size="small"
                          icon={<CircularProgress size={14} />}
                          label={statusAmbiente === "subindo" ? "Subindo…" : "Derrubando…"}
                          data-testid="funcionalidade-ambiente-badge"
                        />
                      )}
                      {statusAmbiente === "ativo" && (
                        <Chip
                          size="small"
                          color="success"
                          label="Ambiente ativo"
                          data-testid="funcionalidade-ambiente-badge"
                        />
                      )}
                      {statusAmbiente === "erro" && (
                        <Tooltip title={motivoAmbienteErro}>
                          <Chip
                            size="small"
                            color="error"
                            label="Erro no ambiente"
                            data-testid="funcionalidade-ambiente-badge"
                          />
                        </Tooltip>
                      )}

                      {statusAmbiente === "ativo" && estadoAmbiente?.url && (
                        <Typography
                          component="a"
                          href={estadoAmbiente.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          variant="caption"
                          data-testid="funcionalidade-ambiente-link"
                        >
                          {estadoAmbiente.url}
                        </Typography>
                      )}

                      {(statusAmbiente === "ativo" || statusAmbiente === "erro") && (
                        <Button
                          size="small"
                          color="error"
                          variant="text"
                          onClick={() => void derrubarAmbiente(funcionalidade)}
                          disabled={ocupada}
                          data-testid="funcionalidade-ambiente-derrubar"
                        >
                          Derrubar
                        </Button>
                      )}
                    </Stack>
                  )}

                  {funcionalidade.status === "em_andamento" && erroAmbiente && (
                    <Alert
                      severity="error"
                      sx={{ mt: 0.75 }}
                      data-testid="funcionalidade-ambiente-erro"
                    >
                      {erroAmbiente}
                    </Alert>
                  )}

                  {/* ---- tarefas do bloco (task-p2-1219, subtarefa 3) ---- */}
                  <Box sx={{ mt: 0.75 }} data-testid="funcionalidade-tarefas-bloco">
                    <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.25 }}>
                      Tarefas do bloco
                    </Typography>
                    {tarefasVinculadas.length === 0 ? (
                      <Typography variant="body2" color="text.secondary" data-testid="funcionalidade-tarefas-vazio">
                        Nenhuma tarefa vinculada
                      </Typography>
                    ) : (
                      tarefasVinculadas.map(tarefa => (
                        <Stack
                          key={tarefa.id}
                          direction="row"
                          spacing={0.5}
                          alignItems="center"
                          useFlexGap
                          data-testid="funcionalidade-tarefa-vinculada"
                        >
                          {/* task-p2-1229: código da tarefa à esquerda (external_id);
                              payload legado sem `codigo` cai no fallback `#<id>`. */}
                          <Typography
                            variant="caption"
                            component="span"
                            sx={{ fontFamily: "monospace", color: "text.secondary", flexShrink: 0 }}
                            data-testid="funcionalidade-tarefa-codigo"
                          >
                            {tarefa.codigo ?? `#${tarefa.id}`}
                          </Typography>
                          <Typography variant="body2" noWrap title={tarefa.titulo ?? `Tarefa ${tarefa.id}`}>
                            {tarefa.titulo ?? `Tarefa ${tarefa.id}`}
                          </Typography>
                          {tarefa.pausada && (
                            <Chip size="small" label="Pausada" variant="outlined" data-testid="funcionalidade-tarefa-pausada" />
                          )}
                          {/* task-p2-1229: desvincular esta tarefa do bloco (ação
                              destrutiva — exige confirmação antes do DELETE). */}
                          <Box sx={{ flex: 1 }} />
                          <IconButton
                            size="small"
                            onClick={() => setConfirmacao({ tipo: "desvincular", funcionalidade, taskId: tarefa.id })}
                            disabled={ocupada}
                            aria-label={`Desvincular tarefa ${tarefa.codigo ?? `#${tarefa.id}`}`}
                            data-testid={`funcionalidade-desvincular-${tarefa.id}`}
                          >
                            <LinkOffRounded />
                          </IconButton>
                        </Stack>
                      ))
                    )}
                  </Box>

                  {erroAcao[funcionalidade.id] && (
                    <Alert
                      severity="error"
                      sx={{ mt: 0.75 }}
                      data-testid="funcionalidade-acao-erro"
                    >
                      {erroAcao[funcionalidade.id]}
                    </Alert>
                  )}
                </Box>
              )
            })}
          </Stack>
        )}

        {/* ---- confirmação de ação destrutiva (task-p2-1229) ---- */}
        <Dialog
          open={confirmacao !== null}
          onClose={() => setConfirmacao(null)}
          maxWidth="xs"
          fullWidth
          data-testid="funcionalidades-confirmacao-dialog"
        >
          <DialogTitle>
            {confirmacao?.tipo === "excluir" ? "Excluir funcionalidade" : "Desvincular tarefa"}
          </DialogTitle>
          <DialogContent>
            <DialogContentText data-testid="funcionalidades-confirmacao-texto">
              {confirmacao?.tipo === "excluir" &&
                `Excluir a funcionalidade "${confirmacao.funcionalidade.nome}"? Essa ação não pode ser desfeita.`}
              {confirmacao?.tipo === "desvincular" &&
                `Desvincular a tarefa ${confirmacao ? (
                  (confirmacao.funcionalidade.tarefas_vinculadas ?? []).find(tarefa => tarefa.id === confirmacao.taskId)?.codigo
                  ?? `#${confirmacao.taskId}`
                ) : ""} da funcionalidade "${confirmacao?.funcionalidade.nome}"? A tarefa continua existindo.`}
            </DialogContentText>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setConfirmacao(null)} disabled={emVoo !== null} data-testid="funcionalidades-confirmacao-cancelar">
              Cancelar
            </Button>
            <Button
              color="error"
              variant="contained"
              disabled={emVoo !== null}
              onClick={() => {
                if (confirmacao === null) return
                const alvo = confirmacao
                setConfirmacao(null)
                if (alvo.tipo === "excluir") void excluirFuncionalidade(alvo.funcionalidade)
                else void desvincularTarefa(alvo.funcionalidade, alvo.taskId ?? 0)
              }}
              data-testid="funcionalidades-confirmacao-ok"
            >
              Confirmar
            </Button>
          </DialogActions>
        </Dialog>
      </DialogContent>
    </Dialog>
  )
}
