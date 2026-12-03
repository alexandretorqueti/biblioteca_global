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
 *  - Vínculo: `POST /gerenteagentes/funcionalidades/:id/tarefas/:taskId/vincular`
 *    com tarefas da prop `tasks` (id + título + status; já vinculadas à mesma
 *    funcionalidade ficam ocultas). Sucesso dispara `onTaskLinked(taskId,
 *    funcionalidadeId)` para o pai atualizar o estado local da tarefa e o
 *    progresso 'N/M' recomputar. 404/400 inline no item.
 *
 * Estados de tela: carregando (CircularProgress), vazio ('Nenhuma funcionalidade
 * criada ainda.' — sem erro/toast, aceite explícito da GF3) e falha de requisição
 * (aviso inline, sem derrubar o componente). Ações em voo desabilitam os controles
 * correspondentes (sem duplo clique).
 *
 * Autocontido: nenhuma dependência de contexto global além da prop `request`.
 */
import { useCallback, useEffect, useState, type FormEvent } from "react"
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogContent, DialogTitle,
  FormControl, IconButton, NativeSelect, Stack, Switch, TextField, Typography,
} from "@mui/material"
import { AddRounded, CloseRounded, LinkRounded } from "@mui/icons-material"

/** Mesma regra do backend (`criarFuncionalidade` no gerenteagentes.service.ts). */
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]*$/

/** Subconjunto de Task usado pelo painel (aceita o Task local do OperationMapScreen por estrutura). */
export interface Task {
  id: number
  titulo?: string
  status: string
  /** Vínculo com a funcionalidade — devolvido por /gerenteagentes/tarefas-com-status. */
  funcionalidadeId?: number | null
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
   * Aviso ao pai após vínculo bem-sucedido: atualize `funcionalidadeId` da
   * tarefa no estado local para o progresso 'N/M' recomputar imediatamente.
   */
  onTaskLinked?: (taskId: number, funcionalidadeId: number) => void
}

/** Status de tarefa que contam como concluídas no progresso do bloco. */
const BLOCK_DONE_STATUSES = new Set(["completed", "verified", "deployed"])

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

interface ErrosFormulario {
  projeto?: string
  slug?: string
  nome?: string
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
}: FuncionalidadesPanelProps) {
  const [funcionalidades, setFuncionalidades] = useState<Funcionalidade[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [erro, setErro] = useState<string | null>(null)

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
  /** Chave da requisição em voo ('criar' | `toggle:<id>` | `vincular:<id>`); bloqueia duplo clique. */
  const [emVoo, setEmVoo] = useState<string | null>(null)
  /** Erro inline (404/400/500) keyed por funcionalidade — toggle e vínculo. */
  const [erroAcao, setErroAcao] = useState<Record<number, string>>({})
  /** Seleção do seletor de tarefa por funcionalidade (string do <select>). */
  const [vinculoSelecao, setVinculoSelecao] = useState<Record<number, string>>({})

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
      setFuncionalidades(Array.isArray(result) ? result : result?.items ?? [])
    } catch (e) {
      // Falha (401/500/rede) vira aviso inline; o componente continua montado.
      setFuncionalidades(null)
      setErro(e instanceof Error ? e.message : "Não foi possível carregar as funcionalidades.")
    } finally {
      setLoading(false)
    }
  }, [request, managedProjectId])

  useEffect(() => {
    if (open) void carregar()
  }, [open, carregar])

  const nomeProjeto = useCallback((slug: string) => (
    projects.find(project => project.slug === slug)?.nome ?? slug
  ), [projects])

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

  /** POST vincular — sucesso avisa o pai (onTaskLinked) para o progresso recomputar. */
  const vincularTarefa = useCallback(async (funcionalidade: Funcionalidade) => {
    if (emVoo !== null) return
    const taskId = Number(vinculoSelecao[funcionalidade.id])
    if (!Number.isSafeInteger(taskId) || taskId <= 0) return
    setEmVoo(`vincular:${funcionalidade.id}`)
    setErroAcao(prev => {
      if (!(funcionalidade.id in prev)) return prev
      const proximo = { ...prev }
      delete proximo[funcionalidade.id]
      return proximo
    })
    try {
      await request(
        "POST",
        `/gerenteagentes/funcionalidades/${funcionalidade.id}/tarefas/${taskId}/vincular`,
      )
      setVinculoSelecao(prev => ({ ...prev, [funcionalidade.id]: "" }))
      onTaskLinked?.(taskId, funcionalidade.id)
    } catch (e) {
      // 404 'Tarefa não encontrada' / 'Funcionalidade não encontrada' / 400 → inline.
      setErroAcao(prev => ({ ...prev, [funcionalidade.id]: mensagemDeErro(e) }))
    } finally {
      setEmVoo(null)
    }
  }, [emVoo, vinculoSelecao, request, onTaskLinked])

  if (!open) return null

  const vazia = !loading && erro === null && funcionalidades !== null && funcionalidades.length === 0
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

        {!loading && funcionalidades !== null && funcionalidades.length > 0 && (
          <Stack spacing={1}>
            {funcionalidades.map(funcionalidade => {
              const progresso = calcularProgressoBloco(tasks, funcionalidade.id)
              const tarefasDisponiveis = tasks.filter(task => task.funcionalidadeId !== funcionalidade.id)
              const vincularEmVoo = emVoo === `vincular:${funcionalidade.id}`
              const autorizadoEmFormatado = formatarDataHora(funcionalidade.autorizadoEm)
              return (
                <Box
                  key={funcionalidade.id}
                  data-testid="funcionalidade-item"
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
                    <Typography variant="body2" color="text.secondary" data-testid="funcionalidade-progresso">
                      {progresso.concluidas}/{progresso.total}
                    </Typography>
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

                    {tarefasDisponiveis.length > 0 ? (
                      <Stack direction="row" spacing={0.75} alignItems="center">
                        <FormControl size="small" sx={{ minWidth: 200 }}>
                          <NativeSelect
                            value={vinculoSelecao[funcionalidade.id] ?? ""}
                            data-testid="funcionalidade-vinculo-select"
                            inputProps={{
                              "aria-label": `Vincular tarefa à funcionalidade ${funcionalidade.nome}`,
                            }}
                            disabled={ocupada}
                            onChange={event => setVinculoSelecao(prev => ({
                              ...prev,
                              [funcionalidade.id]: String(event.target.value),
                            }))}
                          >
                            <option value="">Vincular tarefa…</option>
                            {tarefasDisponiveis.map(task => (
                              <option key={task.id} value={String(task.id)}>
                                #{task.id} {task.titulo ?? `Tarefa ${task.id}`} ({task.status})
                              </option>
                            ))}
                          </NativeSelect>
                        </FormControl>
                        <Button
                          size="small"
                          variant="outlined"
                          startIcon={<LinkRounded />}
                          disabled={ocupada || !vinculoSelecao[funcionalidade.id]}
                          onClick={() => void vincularTarefa(funcionalidade)}
                          data-testid="funcionalidade-vinculo-botao"
                        >
                          {vincularEmVoo ? "Vinculando…" : "Vincular"}
                        </Button>
                      </Stack>
                    ) : (
                      <Typography variant="caption" color="text.secondary">
                        Nenhuma tarefa disponível para vincular.
                      </Typography>
                    )}
                  </Stack>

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
      </DialogContent>
    </Dialog>
  )
}
