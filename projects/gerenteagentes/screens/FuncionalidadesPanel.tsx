/**
 * FuncionalidadesPanel — painel de funcionalidades do Mapa de agentes (GF3, subtarefa 1).
 *
 * Lista as funcionalidades retornadas por `GET /gerenteagentes/funcionalidades`
 * (contrato GF2, payload camelCase vindo do drizzle): nome, status
 * ('em_andamento' | 'concluida'), syncState ('ok' | 'conflict') e o indicador
 * de deployAutorizado. O progresso do bloco ('N/M') é calculado client-side a
 * partir da prop `tasks`: total = tarefas com `funcionalidadeId` igual ao id da
 * funcionalidade; concluídas = subconjunto com status ∈ completed/verified/deployed.
 *
 * Estados de tela: carregando (CircularProgress), vazio ('Nenhuma funcionalidade
 * criada ainda.' — sem erro/toast, aceite explícito da GF3) e falha de requisição
 * (aviso inline, sem derrubar o componente).
 *
 * Autocontido: nenhuma dependência de contexto global além da prop `request`.
 */
import { useCallback, useEffect, useState } from "react"
import {
  Alert, Box, Chip, CircularProgress, Dialog, DialogContent, DialogTitle,
  IconButton, Stack, Typography,
} from "@mui/material"
import { CloseRounded } from "@mui/icons-material"

/** Subconjunto de Task usado pelo painel (aceita o Task local do OperationMapScreen por estrutura). */
export interface Task {
  id: number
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

export interface FuncionalidadesPanelProps {
  open: boolean
  onClose: () => void
  tasks: Task[]
  projects: Array<{ id: number; nome: string; slug: string }>
  /** Projeto gerenciado selecionado na tela; vazio/undefined lista todos. */
  managedProjectId?: number | ""
  request: FuncionalidadesRequest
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
}: FuncionalidadesPanelProps) {
  const [funcionalidades, setFuncionalidades] = useState<Funcionalidade[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [erro, setErro] = useState<string | null>(null)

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

  if (!open) return null

  const vazia = !loading && erro === null && funcionalidades !== null && funcionalidades.length === 0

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
                </Box>
              )
            })}
          </Stack>
        )}
      </DialogContent>
    </Dialog>
  )
}
