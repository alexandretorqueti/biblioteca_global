import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from "@mui/material"
import { AddRounded, CloseRounded, PersonRounded } from "@mui/icons-material"
import type {
  CadastroDataSource,
  CustomAction,
  EntityRecord,
  FieldValues,
} from "../types"
import DynamicForm, {
  type DynamicField,
  type DynamicFormValues,
} from "./DynamicForm"
import JsonGrid, {
  type JsonGridColumnConfig,
  type JsonRecord,
} from "./JsonGrid"
import type { GeradorSistemaChildRoute } from "../gerador-screens"

interface CadastroProps<T extends EntityRecord> {
  dataSource: CadastroDataSource<T>
  title: string
  fields: DynamicField[]
  columnLabels?: Record<string, string>
  gridColumns?: Record<string, JsonGridColumnConfig>
  hiddenColumns?: string[]
  columns?: 1 | 2 | 3
  newLabel?: string
  description?: string
  /** Filhos master-detail. */
  children?: Array<{
    childResource: string
    fkField: string
    label: string
    dataSource: CadastroDataSource<EntityRecord>
  }>
  /** Ações customizadas (botões com estado executando/sucesso/erro). */
  actions?: CustomAction[]
  /** Ações por linha (botões em cada registro da grid). */
  rowActions?: CustomAction[]
  /** Executa uma ação customizada (injetado pelo runtime; UI não fala HTTP). */
  executeAction?: (action: CustomAction, context?: { row?: EntityRecord }) => Promise<{ message: string }>
  /**
   * Busca de endereço por CEP (task-p18-1315, subtarefa 3) — repassada ao
   * DynamicForm. Injetada pelo runtime (apps/web conecta o CepClient do
   * api-client). Ausente = nenhum formulário dispara busca de CEP.
   */
  cepLookup?: (cepNormalizado: string) => Promise<import("../utils/cepLookup").CepLookupResult | null>
  /** Rotas filhas com contexto (navegação hierárquica). */
  childRoutes?: GeradorSistemaChildRoute[]
  /** Callback quando usuário clica em botão de rota filha. */
  onChildRouteClick?: (route: GeradorSistemaChildRoute, parentRow: EntityRecord) => void
  /** Filtros aplicados ao carregar dados (para navegação hierárquica). */
  filters?: Record<string, string | number | boolean>
  /** Ordenação padrão ao carregar dados. */
  defaultOrderBy?: import("@biblioteca-global/shared").CrudOrderByItem[]
}

export default function Cadastro<T extends EntityRecord>({
  dataSource,
  title,
  fields,
  columnLabels = {},
  gridColumns = {},
  hiddenColumns = [],
  columns = 2,
  newLabel = "Novo registro",
  description = "Inclusão, edição, listagem e exclusão por funções injetadas.",
  children: childScreens = [],
  actions = [],
  rowActions = [],
  executeAction,
  cepLookup,
  childRoutes = [],
  onChildRouteClick,
  filters,
  defaultOrderBy,
}: CadastroProps<T>) {
  const [rows, setRows] = useState<T[]>([])
  const [gridRows, setGridRows] = useState<T[]>([])
  const [selectedRow, setSelectedRow] = useState<T | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<T | null>(null)
  const [loading, setLoading] = useState(true)
  /** Estado por tipo de ação: create/update/delete/null. null = inativo (nenhum botão desabilitado). */
  const [actionState, setActionState] = useState<
    "create" | "update" | "delete" | null
  >(null)
  /** Feedback visual: sucesso/erro. */
  const [feedback, setFeedback] = useState<{
    type?: "success" | "error"
    message: string
  } | null>(null)
  /** Ação customizada em execução (id) — desabilita todos os botões de ação. */
  const [executandoAcao, setExecutandoAcao] = useState<string | null>(null)
  // Diálogo de confirmação de ações custom (macro 3): quando a action declara
  // `confirm`, a execução só acontece depois do "Executar" no dialog.
  const [acaoConfirmar, setAcaoConfirmar] = useState<{
    action: CustomAction
    row?: EntityRecord
  } | null>(null)
  /** Feedback por ação customizada (success/error), chave `${rowId}_${actionId}` — para ações globais a chave é `${actionId}`. */
  const [acaoFeedback, setAcaoFeedback] = useState<
    Record<string, { type: "success" | "error"; message: string }>
  >({})

  // Cache de filhos: `${rowId}_${fkField}` → EntityRecord[]
  const [filhosCache, setFilhosCache] = useState<Record<string, EntityRecord[]>>({})
  // Filhos sendo carregados (por chave) para exibir loading.
  const [carregandoFilhosChave, setCarregandoFilhosChave] = useState<string | null>(null)

  // Cache para resolução de FKs (multipleChoice na grid)
  const [fkCache, setFkCache] = useState<Record<string, Map<string, string>>>({})

  const resolveFks = useCallback(async (rows: T[]): Promise<T[]> => {
    // Identificar campos multipleChoice que são FKs
    const fkFields = fields.filter(
      (f) => f.type === "multipleChoice" && f.multipleChoice?.resource && f.multipleChoice?.loadOptions
    )
    if (fkFields.length === 0) return rows

    // Resolver cada FK
    const resolvedRows = rows.map((row) => ({ ...row })) as T[]
    for (const field of fkFields) {
      const { resource, idField, displayField, loadOptions } = field.multipleChoice!
      if (!loadOptions) continue

      const cacheKey = `${resource}_${idField}_${displayField}`

      let cache = fkCache[cacheKey]
      if (!cache) {
        // Carregar opções da resource
        const options = await loadOptions("")
        cache = new Map(options.map((o) => [String(o[idField as keyof typeof o]), String(o[displayField as keyof typeof o] ?? "")]))
        setFkCache((prev) => ({ ...prev, [cacheKey]: cache as Map<string, string> }))
      }

      // Mapear IDs para labels
      for (const row of resolvedRows) {
        const fkValue = row[field.name]
        if (fkValue !== null && fkValue !== undefined) {
          const label = cache.get(String(fkValue))
          if (label) {
            const displayRow = row as EntityRecord
            displayRow[field.name] = label
          }
        }
      }
    }
    return resolvedRows
  }, [fields, fkCache])

  const loadRows = useCallback(async () => {
    setLoading(true)

    try {
      const params = {
        ...(filters ? { filters } : {}),
        ...(defaultOrderBy ? { orderBy: defaultOrderBy } : {}),
      }
      const rows = await dataSource.list(Object.keys(params).length > 0 ? params : undefined)
      const resolvedRows = await resolveFks(rows)
      setRows(rows)
      setGridRows(resolvedRows)
    } catch (loadError) {
      setFeedback({
        type: "error",
        message:
          loadError instanceof Error
            ? loadError.message
            : "Não foi possível carregar os registros.",
      })
    } finally {
      setLoading(false)
    }
  }, [dataSource, filters, defaultOrderBy, resolveFks])

  useEffect(() => {
    void loadRows()
  }, [loadRows])

  const openCreate = () => {
    setSelectedRow(null)
    setFeedback(null)
    setFormOpen(true)
  }

  const openEdit = (row: T) => {
    setSelectedRow(row)
    setFeedback(null)
    setFormOpen(true)
  }

  const closeForm = () => {
    if (actionState === null) {
      setFormOpen(false)
      setSelectedRow(null)
    }
  }

  const handleSubmit = async (values: DynamicFormValues) => {
    setActionState(selectedRow ? "update" : "create")
    setFeedback(null)

    try {
      // Filtros hierárquicos são FKs de negócio (ex.: tarefa.projeto_id →
      // projetos_captados.id) — NÃO o escopo da plataforma. O api-client
      // bloqueia a chave camelCase "projetoId" no body (regra de ouro:
      // escopo vem do token), então enviamos a coluna snake_case.
      const payload: FieldValues = { ...values }
      for (const [chave, valor] of Object.entries(filters ?? {})) {
        payload[chave === "projetoId" ? "projeto_id" : chave] = valor
      }
      // Campos opcionais vazios ("") viram undefined: o zod de colunas
      // numéricas rejeita string vazia (ex.: depends_on_task_id, seq).
      for (const [chave, valor] of Object.entries(payload)) {
        if (valor === "") payload[chave] = undefined
      }
      for (const field of fields) {
        if (field.type === "json" && typeof payload[field.name] === "string") {
          const raw = payload[field.name] as string
          if (raw.trim() === "") {
            delete payload[field.name]
          } else {
            try {
              payload[field.name] = JSON.parse(raw)
            } catch {
              // Validação do form bloqueia JSON inválido.
            }
          }
        }
      }

      if (selectedRow) {
        await dataSource.update(selectedRow, payload)
        setFeedback({
          type: "success",
          message: "Registro atualizado com sucesso.",
        })
      } else {
        await dataSource.create(payload)
        setFeedback({
          type: "success",
          message: "Registro cadastrado com sucesso.",
        })
      }

      setFormOpen(false)
      setSelectedRow(null)
      await loadRows()
    } catch (saveError) {
      setFeedback({
        type: "error",
        message:
          saveError instanceof Error
            ? saveError.message
            : "Não foi possível salvar o registro.",
      })
    } finally {
      setActionState(null)
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return

    setActionState("delete")
    setFeedback(null)

    try {
      await dataSource.remove(deleteTarget)
      setFeedback({
        type: "success",
        message: "Registro excluído com sucesso.",
      })
      setDeleteTarget(null)
      await loadRows()
    } catch (deleteError) {
      setFeedback({
        type: "error",
        message:
          deleteError instanceof Error
            ? deleteError.message
            : "Não foi possível excluir o registro.",
      })
    } finally {
      setActionState(null)
    }
  }

  // Executa uma ação customizada com feedback de estado. Ações por linha
  // recebem a linha; o feedback fica vinculado à linha (`${rowId}_${actionId}`).
  const executarAcao = async (action: CustomAction, row?: EntityRecord) => {
    if (!executeAction) return

    // Chave do feedback: linha + ação para rowActions, apenas ação para ações globais.
    const feedbackKey = row
      ? `${dataSource.getRowId(row as unknown as T)}_${action.id}`
      : action.id

    setExecutandoAcao(feedbackKey)
    setAcaoFeedback((prev) => {
      const next = { ...prev }
      delete next[feedbackKey]
      return next
    })

    try {
      const resultado = await executeAction(action, row ? { row } : undefined)
      setAcaoFeedback((prev) => ({
        ...prev,
        [feedbackKey]: {
          type: "success",
          message:
            resultado.message || `Ação "${action.label}" executada com sucesso.`,
        },
      }))
      // Recarregar dados após executar ação por linha
      if (row) {
        await loadRows()
      }
    } catch (acaoError) {
      setAcaoFeedback((prev) => ({
        ...prev,
        [feedbackKey]: {
          type: "error",
          message:
            acaoError instanceof Error
              ? acaoError.message
              : `Não foi possível executar "${action.label}".`,
        },
      }))
    } finally {
      setExecutandoAcao(null)
    }
  }

  /**
   * Porta de entrada das ações (globais e por linha): com `confirm` abre o
   * dialog; sem, executa direto. O dialog reproduz a mesma pipeline de
   * feedback (sucesso/erro) de `executarAcao`.
   */
  const solicitarAcao = (action: CustomAction, row?: EntityRecord): void => {
    if (action.confirm) {
      setAcaoConfirmar({ action, row })
      return
    }
    void executarAcao(action, row)
  }

  const initialValues = useMemo(
    () =>
      selectedRow
        ? fields.reduce<DynamicFormValues>((values, field) => {
            const value = selectedRow[field.name]
            if (
              typeof value === "string" ||
              typeof value === "number" ||
              typeof value === "boolean"
            ) {
              values[field.name] = value
            } else if (
              // multipleChoice multiple (ex.: campo virtual de pivot "tags"):
              // o valor é um array de ids — prefilla a edição.
              Array.isArray(value) &&
              value.every((item) => typeof item === "string" || typeof item === "number")
            ) {
              values[field.name] = value as Array<string | number>
            } else if (
              field.type === "json" &&
              typeof value === "object" &&
              value !== null
            ) {
              values[field.name] = JSON.stringify(value, null, 2)
            }
            return values
          }, {})
        : undefined,
    [fields, selectedRow],
  )

  const formFields = useMemo(
    () =>
      fields.filter((field) =>
        selectedRow ? field.editable !== false : field.insertable !== false,
      ),
    [fields, selectedRow],
  )

  const gridHiddenColumns = fields
    .filter((field) => field.gridVisible === false)
    .map((field) => field.name)

  // Carregar filhos de um registro pai.
  const carregarFilhos = useCallback(
    async (row: T, cs: NonNullable<typeof childScreens>[number]) => {
      const rowId = dataSource.getRowId(row)
      const cacheKey = `${rowId}_${cs.fkField}`

      // Já em cache ou carregando — não dispara nova chamada.
      if (filhosCache[cacheKey] !== undefined || carregandoFilhosChave === cacheKey) {
        return filhosCache[cacheKey] ?? []
      }

      setCarregandoFilhosChave(cacheKey)
      try {
        const itens = await cs.dataSource.list({
          filters: { [cs.fkField]: rowId },
        })
        setFilhosCache((prev) => ({ ...prev, [cacheKey]: itens }))
        return itens
      } catch {
        return []
      } finally {
        setCarregandoFilhosChave(null)
      }
    },
    [filhosCache, carregandoFilhosChave, dataSource],
  )

  const temFilhos = childScreens.length > 0

  // Primeiro filho (sempre definido quando temFilhos).
  const primeiroFilho = temFilhos ? childScreens[0]! : undefined

  // Montar lista de filhos para o registro selecionado (efeito colateral).
  const [filhosRow, setFilhosRow] = useState<EntityRecord[]>([])
  useEffect(() => {
    if (!selectedRow || !temFilhos || !primeiroFilho) {
      setFilhosRow([])
      return
    }

    // Carregar filhos do primeiro childScreen.
    carregarFilhos(selectedRow, primeiroFilho)
      .then((result) => setFilhosRow(result))
      .catch(() => setFilhosRow([]))
  }, [selectedRow, temFilhos, carregarFilhos])

  return (
    <Stack spacing={3}>
      <Stack
        direction={{ xs: "column", sm: "row" }}
        alignItems={{ xs: "stretch", sm: "center" }}
        justifyContent="space-between"
        spacing={2}
      >
        <Box>
          <Typography variant="h5" fontWeight={900}>
            {title}
          </Typography>
          <Typography color="text.secondary">
            {description}
          </Typography>
        </Box>

        <Button
          variant="contained"
          size="large"
          startIcon={<AddRounded />}
          disabled={actionState !== null}
          onClick={openCreate}
        >
          {newLabel}
        </Button>
      </Stack>

      {feedback?.type === "error" && (
        <Alert severity="error">{feedback.message}</Alert>
      )}

      {feedback?.type === "success" && (
        <Alert severity="success">{feedback.message}</Alert>
      )}

      {actions.length > 0 && (
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          {actions.map((action) => {
            const estado = acaoFeedback[action.id]
            const executando = executandoAcao === action.id
            return (
              <Stack key={action.id} spacing={1} alignItems="flex-start">
                <Button
                  variant="outlined"
                  disabled={executandoAcao !== null || !executeAction}
                  onClick={() => solicitarAcao(action)}
                >
                  {executando ? `Executando ${action.label}...` : action.label}
                </Button>
                {estado && (
                  <Alert severity={estado.type} sx={{ py: 0 }}>
                    {estado.message}
                  </Alert>
                )}
              </Stack>
            )
          })}
        </Stack>
      )}

      <JsonGrid
        title={`Lista de ${title.toLowerCase()}`}
        data={gridRows as unknown as JsonRecord[]}
        loading={loading}
        hiddenColumns={[...hiddenColumns, ...gridHiddenColumns]}
        columnLabels={columnLabels}
        columns={gridColumns}
        getRowId={(row) => dataSource.getRowId(row as unknown as T)}
        onEdit={(row) => {
          const id = dataSource.getRowId(row as unknown as T)
          const raw = rows.find((item) => dataSource.getRowId(item) === id)
          openEdit(raw ?? (row as unknown as T))
        }}
        onDelete={(row) => {
          const id = dataSource.getRowId(row as unknown as T)
          const raw = rows.find((item) => dataSource.getRowId(item) === id)
          setDeleteTarget(raw ?? (row as unknown as T))
        }}
        childRoutes={childRoutes}
        onChildRouteClick={onChildRouteClick}
        rowActions={rowActions}
        onRowAction={(action, row) => solicitarAcao(action, row)}
        executandoAcao={executandoAcao}
        acaoFeedback={acaoFeedback}
      />

      <Dialog
        open={formOpen}
        onClose={(_ev, reason) => {
          if (reason === "backdropClick") return
          if (actionState !== null) return
          setFormOpen(false)
          setSelectedRow(null)
        }}
        fullWidth
        maxWidth="md"
      >
        <DialogTitle sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <Box>{selectedRow ? "Editar registro" : newLabel}</Box>
          <IconButton
            aria-label="Fechar formulário"
            size="small"
            disabled={actionState !== null}
            onClick={closeForm}
            data-testid="btn-fechar-form"
          >
            <CloseRounded />
          </IconButton>
        </DialogTitle>

        <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <Box sx={{ pt: 1 }}>
            <DynamicForm
              fields={formFields}
              columns={columns}
              initialValues={initialValues}
              loading={actionState !== null}
              actionState={
                selectedRow ? "update" : (actionState === "create" ? "create" : null)
              }
              submitLabel={selectedRow ? "Salvar alterações" : "Cadastrar"}
              onSubmit={handleSubmit}
              onCancel={closeForm}
              cepLookup={cepLookup}
            />
          </Box>

          {/* Lista de filhos master-detail */}
          {temFilhos && selectedRow && (
            <Paper elevation={0} sx={{ border: "1px solid", borderColor: "divider", borderRadius: 2, overflow: "hidden" }}>
              <Stack direction="row" spacing={1} alignItems="center" sx={{ px: 2, py: 1, bgcolor: "action.hover" }}>
                <PersonRounded sx={{ color: "text.secondary", fontSize: 18 }} />
                <Typography variant="subtitle2">
                  {primeiroFilho!.label} ({filhosRow.length})
                </Typography>
              </Stack>
              <Divider />
              {carregandoFilhosChave && (
                <Box sx={{ p: 2, textAlign: "center", color: "text.disabled" }}>
                  Carregando...
                </Box>
              )}
              {!carregandoFilhosChave && filhosRow.length === 0 && (
                <Box sx={{ p: 2, fontStyle: "italic", color: "text.disabled" }}>
                  Nenhum registro encontrado.
                </Box>
              )}
              {!carregandoFilhosChave && filhosRow.length > 0 && (
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      {filhosRow[0] ? Object.keys(filhosRow[0]).map((col) => (
                        <TableCell key={col} sx={{ fontWeight: 600, fontSize: 12, bgcolor: "action.hover", whiteSpace: "nowrap" }}>
                          {primeiroFilho!.label === col ? primeiroFilho!.label : col}
                        </TableCell>
                      )) : null}
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {filhosRow.map((f: EntityRecord, idx: number) => (
                      <TableRow key={idx}>
                        {Object.keys(f).map((col) => (
                          <TableCell key={col} sx={{ fontSize: 12 }}>
                            {f[col] !== null && typeof f[col] === "object"
                              ? JSON.stringify(f[col])
                              : String(f[col] ?? "")}
                          </TableCell>
                        ))}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </Paper>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(deleteTarget)}
        onClose={() => actionState !== "delete" && setDeleteTarget(null)}
        fullWidth
        maxWidth="xs"
      >
        <DialogTitle sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <Box>Excluir registro</Box>
          <IconButton
            aria-label="Fechar diálogo de exclusão"
            size="small"
            disabled={actionState !== null}
            onClick={() => setDeleteTarget(null)}
            data-testid="btn-fechar-excluir"
          >
            <CloseRounded />
          </IconButton>
        </DialogTitle>

        <DialogContent>
          <Typography>
            Confirma a exclusão deste registro? Esta ação não poderá ser desfeita.
          </Typography>
        </DialogContent>

        <DialogActions>
          <Button disabled={actionState !== null} onClick={() => setDeleteTarget(null)}>
            Cancelar
          </Button>

          <Button color="error" variant="contained" disabled={actionState !== null} onClick={() => void confirmDelete()}>
            {actionState === "delete" ? "Excluindo..." : "Excluir"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Diálogo de confirmação de ação custom (confirm) — global ou por linha. */}
      <Dialog
        open={acaoConfirmar !== null}
        onClose={() => (executandoAcao === null ? setAcaoConfirmar(null) : undefined)}
      >
        <DialogTitle>
          {acaoConfirmar?.action.label ?? "Confirmar ação"}
        </DialogTitle>

        <DialogContent>
          <Typography>{acaoConfirmar?.action.confirm}</Typography>
        </DialogContent>

        <DialogActions>
          <Button disabled={executandoAcao !== null} onClick={() => setAcaoConfirmar(null)}>
            Voltar
          </Button>
          <Button
            variant="contained"
            disabled={executandoAcao !== null}
            onClick={() => {
              const pendente = acaoConfirmar
              setAcaoConfirmar(null)
              if (pendente) void executarAcao(pendente.action, pendente.row)
            }}
          >
            Executar
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  )
}
