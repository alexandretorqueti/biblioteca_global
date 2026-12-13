import { useMemo, useState, type ReactNode } from "react"
import { AddTaskRounded } from "@mui/icons-material"
import { Alert, Box, Button, Checkbox, CircularProgress, FormControlLabel, MenuItem, Stack, TextField } from "@mui/material"
import { montarOpcoesDependencia } from "../src/shared/tarefa-dependencia-opcoes"

export interface TarefaFormProjeto {
  id: number
  nome: string
}

export interface TarefaFormValues {
  projetoId: string
  titulo: string
  descricao: string
  tipo: "desenvolvimento" | "automacao" | "verificacao"
  dependsOnTaskIds: number[]
  /** Id da funcionalidade selecionada ("" = sem funcionalidade). */
  funcionalidadeId: string
  /** Modo urgente: execução direta na base, sem análise (só para tipo desenvolvimento). */
  urgente: boolean
}

/** Linha de funcionalidade exibida no select do formulário (shape do GET /gerenteagentes/funcionalidades). */
export interface TarefaFormFuncionalidade {
  id: number
  nome: string
  slug: string
  status: string
}
export interface TarefaFormTask {
  id: number
  titulo: string
  projetoId: number
  status?: string
  /** Código externo da tarefa (payload tarefas-com-status) — exibido antes do título. */
  externalId?: string | null
  /** Usado na ordenação das opções de dependência (mais nova primeiro). */
  createdAt?: string | number | Date | null
}

export const TIPO_TAREFA_OPTIONS = [
  { value: "desenvolvimento", label: "Desenvolvimento" },
  { value: "automacao", label: "Automação" },
  { value: "verificacao", label: "Verificação" },
] as const

interface TarefaFormProps {
  projetos: TarefaFormProjeto[]
  loading?: boolean
  error?: string | null
  success?: string | null
  dependencyError?: string | null
  submitLabel?: string
  onSubmit: (values: TarefaFormValues) => void | boolean | Promise<void | boolean>
  tarefas?: TarefaFormTask[]
  /**
   * Quando a prop está definida (mesmo array vazio), renderiza o select
   * "Funcionalidades". Desabilitado até um projeto ser selecionado.
   */
  funcionalidades?: TarefaFormFuncionalidade[]
  /** Chamado quando o usuário troca o projeto no select (permite ao pai recarregar funcionalidades). */
  onProjetoChange?: (projetoId: string) => void
}

/** Formulário único de criação de tarefa, usado em tela e em modais. */
export default function TarefaForm({
  projetos,
  loading = false,
  error = null,
  success = null,
  dependencyError = null,
  submitLabel = "Criar Tarefa",
  onSubmit,
  tarefas = [],
  funcionalidades,
  onProjetoChange,
}: TarefaFormProps): ReactNode {
  const [projetoId, setProjetoId] = useState("")
  const [funcionalidadeId, setFuncionalidadeId] = useState("")
  const [titulo, setTitulo] = useState("")
  const [descricao, setDescricao] = useState("")
  const [tipo, setTipo] = useState<TarefaFormValues["tipo"]>("desenvolvimento")
  const [dependsOnTaskIds, setDependsOnTaskIds] = useState<number[]>([])
  const [urgente, setUrgente] = useState(false)

  // A API recusa urgente com tipo != desenvolvimento (400 honesto na criação);
  // o formulário espelha a regra: trocar o tipo descarta a marca de urgência.
  const trocarTipo = (novoTipo: TarefaFormValues["tipo"]) => {
    setTipo(novoTipo)
    if (novoTipo !== "desenvolvimento") setUrgente(false)
  }

  const errosCampos = useMemo(() => {
    const erros: string[] = []
    if (!projetoId.trim()) erros.push("Projeto é obrigatório")
    if (!titulo.trim()) erros.push("Título é obrigatório")
    return erros
  }, [projetoId, titulo])

  const submit = async () => {
    if (errosCampos.length > 0 || loading) return
    const result = await onSubmit({ projetoId, titulo: titulo.trim(), descricao: descricao.trim(), tipo, dependsOnTaskIds, funcionalidadeId, urgente })
    if (result === false) return
    setProjetoId("")
    setTitulo("")
    setDescricao("")
    setTipo("desenvolvimento")
    setDependsOnTaskIds([])
    setFuncionalidadeId("")
    setUrgente(false)
  }

  // Opções de dependência via módulo canônico (task-p2-1265): filtro do
  // projeto + exclusão de status finais + ordem mais-nova→mais-antiga +
  // código antes do título. A tela é de inclusão, então não há selfId/salvos.
  const opcoesDependencia = useMemo(
    () => montarOpcoesDependencia(tarefas.filter((tarefa) => String(tarefa.projetoId) === projetoId)),
    [tarefas, projetoId],
  )

  const trocarProjeto = (novoProjetoId: string) => {
    setProjetoId(novoProjetoId)
    // Trocar de projeto descarta a funcionalidade selecionada (as opções pertencem ao projeto anterior).
    setFuncionalidadeId("")
    onProjetoChange?.(novoProjetoId)
  }

  return (
    <Stack spacing={2} data-testid="tarefa-form">
      {error && <Alert severity="error" data-testid="api-error">{error}</Alert>}
      {success && <Alert severity="success" data-testid="success-alert">{success}</Alert>}

      <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
        <TextField
          select label="Projeto" value={projetoId} onChange={(e) => trocarProjeto(e.target.value)}
          required fullWidth inputProps={{ "data-testid": "input-projeto-id" }}
        >
          <MenuItem value="" disabled>Selecione um projeto</MenuItem>
          {projetos.map((projeto) => <MenuItem key={projeto.id} value={String(projeto.id)}>{projeto.nome}</MenuItem>)}
        </TextField>
        <TextField
          select label="Tipo de tarefa" value={tipo}
          onChange={(e) => trocarTipo(e.target.value as TarefaFormValues["tipo"])}
          required fullWidth inputProps={{ "data-testid": "input-tipo" }}
        >
          {TIPO_TAREFA_OPTIONS.map((opcao) => <MenuItem key={opcao.value} value={opcao.value}>{opcao.label}</MenuItem>)}
        </TextField>
      </Stack>

      {funcionalidades !== undefined && (
        <TextField
          select label="Funcionalidades" value={funcionalidadeId}
          onChange={(e) => setFuncionalidadeId(e.target.value)}
          SelectProps={{ displayEmpty: true }}
          fullWidth disabled={!projetoId} inputProps={{ "data-testid": "input-funcionalidade" }}
        >
          <MenuItem value="">— Sem funcionalidade —</MenuItem>
          {funcionalidades.map((funcionalidade) => (
            <MenuItem key={funcionalidade.id} value={String(funcionalidade.id)}>{funcionalidade.nome} ({funcionalidade.slug})</MenuItem>
          ))}
        </TextField>
      )}

      <TextField
        label="Título" value={titulo} onChange={(e) => setTitulo(e.target.value)} required fullWidth
        error={!titulo.trim() && titulo.length > 0} inputProps={{ "data-testid": "input-titulo" }}
      />
      <TextField select SelectProps={{ multiple: true }} label="Depende das tarefas" value={dependsOnTaskIds.map(String)} onChange={(e) => setDependsOnTaskIds((e.target.value as unknown as string[]).map(Number).filter((id) => Number.isSafeInteger(id)))} fullWidth error={Boolean(dependencyError)} helperText={dependencyError || "Todas as dependências precisam estar no mesmo projeto."} inputProps={{ "data-testid": "input-dependencias" }}>
        {opcoesDependencia.map((opcao) => <MenuItem key={opcao.id} value={String(opcao.id)}>{opcao.display}</MenuItem>)}
      </TextField>
      <TextField
        label="Descrição" value={descricao} onChange={(e) => setDescricao(e.target.value)}
        multiline rows={3} fullWidth inputProps={{ "data-testid": "input-descricao" }}
      />
      <FormControlLabel
        control={
          <Checkbox
            checked={urgente} onChange={(e) => setUrgente(e.target.checked)}
            disabled={tipo !== "desenvolvimento"}
            inputProps={{ "data-testid": "input-urgente" }}
          />
        }
        label="Urgente (execução direta na base, sem análise)"
      />
      <Box>
        <Button
          variant="contained" startIcon={loading ? <CircularProgress size={20} /> : <AddTaskRounded />}
          onClick={submit} disabled={errosCampos.length > 0 || loading} data-testid="btn-enviar"
        >
          {loading ? "Criando..." : submitLabel}
        </Button>
      </Box>
    </Stack>
  )
}
