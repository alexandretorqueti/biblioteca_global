import { FormEvent, useEffect, useMemo, useRef, useState } from "react"
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Paper,
  Stack,
  Typography,
} from "@mui/material"
import Field from "./fields/Field"
import {
  resolverMinDateDinamico,
  validateDynamicForm,
  type FormErrors,
} from "../utils/formValidation"
import {
  aplicarResultadoCep,
  inferirMapeamentoCep,
  normalizarCep,
  type CepLookupResult,
} from "../utils/cepLookup"
import type {
  DynamicField,
  DynamicFormValue,
  DynamicFormValues,
} from "../types"

export type {
  DynamicField,
  DynamicFieldOption,
  DynamicFieldType,
  DynamicFormValues,
} from "../types"

export interface DynamicFormProps {
  fields: DynamicField[]
  title?: string
  submitLabel?: string
  cancelLabel?: string
  columns?: 1 | 2 | 3
  initialValues?: DynamicFormValues
  loading?: boolean
  successMessage?: string
  /** Identificador de ação atual (create/update/delete) para rótulo dinâmico. */
  actionState?: "create" | "update" | "delete" | null
  onSubmit: (values: DynamicFormValues) => void | Promise<void>
  onCancel?: () => void
  /**
   * Busca de CEP injetável (task-p18-1315): disparada quando um campo com
   * mask/validator "cep" atinge exatamente 8 dígitos. A UI continua sem
   * HTTP — quem injeta a função decide o serviço (ex.: ViaCEP) via runtime.
   * Retornar null (ou lançar erro) apenas ignora: campos seguem editáveis e
   * a submissão nunca é bloqueada.
   */
  cepLookup?: (cepNormalizado: string) => Promise<CepLookupResult | null> | CepLookupResult | null
  /**
   * Mapeamento explícito nomeDoCampo → chave do resultado (opcional). Sem
   * ele, o mapeamento é inferido pelos nomes/rótulos dos campos (logradouro,
   * bairro, cidade, uf/estado). Campos "numero"/"observacoes" nunca são
   * tocados em nenhuma das formas.
   */
  cepFieldMapping?: Readonly<Record<string, keyof CepLookupResult>>
}

/** Labels usadas no botão de submit durante cada estado de ação. */
const SUBMIT_LABELS_LOADING: Record<string, string> = {
  create: "Cadastrando...",
  update: "Salvando...",
  delete: "Excluindo...",
}

/**
 * Igualdade por conteúdo entre dois valores de campo (task-p2-1378):
 * escalares com ===; arrays comparados elemento a elemento na mesma ordem.
 */
function valorConteudoIgual(
  a: DynamicFormValue | undefined,
  b: DynamicFormValue | undefined,
): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, indice) => item === b[indice])
  }
  return a === b
}

/**
 * Comparação rasa/estrutural de mapas de valores (task-p2-1378).
 */
function conteudoValoresIguais(
  a: DynamicFormValues | undefined,
  b: DynamicFormValues | undefined,
): boolean {
  const mapaA = a ?? {}
  const mapaB = b ?? {}
  const chavesA = Object.keys(mapaA)
  const chavesB = Object.keys(mapaB)
  if (chavesA.length !== chavesB.length) return false
  return chavesA.every(chave => chave in mapaB && valorConteudoIgual(mapaA[chave], mapaB[chave]))
}

export default function DynamicForm({
  fields,
  title,
  submitLabel = "Enviar",
  cancelLabel = "Cancelar",
  columns = 2,
  initialValues,
  loading = false,
  successMessage,
  actionState = null,
  onSubmit,
  onCancel,
  cepLookup,
  cepFieldMapping,
}: DynamicFormProps) {
  const displaySubmitLabel =
    loading && actionState !== null
      ? SUBMIT_LABELS_LOADING[actionState] ?? "Executando..."
      : submitLabel;
  const defaultValues = useMemo(
    () =>
      fields.reduce<DynamicFormValues>((values, field) => {
        values[field.name] =
          field.defaultValue ??
          (field.type === "switch" || field.type === "boolean" ? false : "")
        return values
      }, {}),
    [fields],
  )

  const [values, setValues] = useState<DynamicFormValues>({
    ...defaultValues,
    ...initialValues,
  })
  const [errors, setErrors] = useState<FormErrors>({})

  // --- Auto-preenchimento por CEP (task-p18-1315, subtarefa 2) ---
  // O formulário "é edição com dados prévios" quando initialValues traz algum
  // valor não vazio — nesse caso, sobrescrever campos já preenchidos exige
  // confirmação via diálogo MUI (regra de borda b).
  const temValoresPrevios = useMemo(
    () =>
      Object.values(initialValues ?? {}).some(
        (v) => v !== undefined && v !== null && v !== "",
      ),
    [initialValues],
  )

  /**
   * Um campo está "vazio" quando não tem valor utilizável — ignorando o
   * placeholder default de telefone ("+55"): auto-preenchimento só preenche
   * campos realmente vazios, e esse placeholder nunca conta como valor do
   * usuário (regra de borda a/b).
   */
  const campoVazio = (valor: DynamicFormValues[string] | undefined): boolean =>
    valor === undefined ||
    valor === null ||
    valor === "" ||
    valor === "+55" ||
    (typeof valor === "string" && valor.trim().length === 0)

  const mapeamentoCep = useMemo(
    () => cepFieldMapping ?? inferirMapeamentoCep(fields),
    [cepFieldMapping, fields],
  )
  const camposCep = useMemo(
    () =>
      fields.filter(
        (f) => f.mask === "cep" || f.validator === "cep",
      ),
    [fields],
  )

  // Rastreia o último CEP já consultado por campo para não repetir busca
  // enquanto o usuário mantém o mesmo número digitado.
  const ultimoCepConsultado = useRef<Map<string, string>>(new Map())
  // Guarda contra corrida: respostas de CEPs antigos não são aplicadas.
  const versaoCep = useRef(0)
  // Espelho síncrono de `values` para leitura dentro de callbacks assíncronos
  // (setValues é funcional; a comparação usa sempre o estado mais recente).
  const valuesRef = useRef<DynamicFormValues>({
    ...defaultValues,
    ...initialValues,
  })
  const [confirmacaoCep, setConfirmacaoCep] = useState<{
    resultado: CepLookupResult
    camposPreencher: Array<{ name: string; valor: string }>
  } | null>(null)
  const [buscaCepAtiva, setBuscaCepAtiva] = useState(false)

  const aplicarResultado = (
    resultado: CepLookupResult | null | undefined,
    sobrescrever: boolean,
  ) => {
    if (!resultado) return
    setValues((current) => {
      // Sem sobrescrita: só preenche campos vazios (regras a/b).
      if (!sobrescrever) {
        const { values: aplicados } = aplicarResultadoCep(
          current,
          mapeamentoCep,
          resultado,
        )
        return aplicados
      }
      // Com confirmação explícita do usuário (região de edição): sobrescreve
      // todos os campos mapeados que a busca trouxe — inclusive os que já
      // tinham valor; campos vazios também são preenchidos.
      const next = { ...current }
      for (const [nomeCampo, chave] of Object.entries(mapeamentoCep)) {
        const valor = resultado[chave]
        if (typeof valor === "string" && valor.length > 0) {
          next[nomeCampo] = valor
        }
      }
      return next
    })
  }

  const executarBuscaCep = async (cep: string) => {
    const versaoAtual = ++versaoCep.current
    setBuscaCepAtiva(true)
    try {
      const resultado = await cepLookup?.(cep)
      if (versaoAtual !== versaoCep.current) return
      if (!resultado) return
      const { camposPreencher } = (() => {
        const campos: Array<{ name: string; valor: string }> = []
        for (const [nomeCampo, chave] of Object.entries(mapeamentoCep)) {
          const valor = resultado[chave]
          if (typeof valor === "string" && valor.length > 0) {
            campos.push({ name: nomeCampo, valor })
          }
        }
        return { camposPreencher: campos }
      })()
      if (!temValoresPrevios) {
        // Criação: aplica diretamente somente nos campos vazios (regras a/c).
        aplicarResultado(resultado, false)
        return
      }
      // Edição com dados prévios: se algum campo mapeado já tem valor,
      // exige confirmação via diálogo antes de sobrescrever (regra b).
      const precisaConfirmar = camposPreencher.some(({ name }) => {
        const atual = valuesRef.current[name]
        return !campoVazio(atual)
      })
      if (!precisaConfirmar) {
        aplicarResultado(resultado, false)
        return
      }
      setConfirmacaoCep({ resultado, camposPreencher })
    } catch {
      // Regra (c): erro na busca apenas ignora — campos seguem editáveis.
    } finally {
      if (versaoAtual === versaoCep.current) {
        setBuscaCepAtiva(false)
      }
    }
  }

  // task-p2-1378: sincronização por CONTEÚDO, não por identidade.
  // Consumidores passam `initialValues` como literal inline; qualquer re-render
  // do pai cria um objeto novo com o mesmo conteúdo e o reset antigo descartava
  // os valores digitados ("a tela recarrega e desfaz as alterações"). O reset só
  // acontece quando o conteúdo mesclado muda de fato (troca de tarefa/subtarefa ou
  // recarga real de dados). Sem loop de renders: `setValues`/`setErrors` só disparam
  // no diff real e a comparação usa sempre o último conteúdo aplicado.
  const ultimoConteudoAplicado = useRef<DynamicFormValues>({
    ...defaultValues,
    ...initialValues,
  })

  useEffect(() => {
    const mesclado = { ...defaultValues, ...initialValues }
    if (conteudoValoresIguais(ultimoConteudoAplicado.current, mesclado)) {
      return
    }
    ultimoConteudoAplicado.current = mesclado
    setValues(mesclado)
    setErrors({})
  }, [defaultValues, initialValues])

  useEffect(() => {
    valuesRef.current = values
  }, [values])

  const updateValue = (
    name: string,
    value: DynamicFormValues[string],
  ) => {
    setValues((current) => ({ ...current, [name]: value }))
    setErrors((current) => {
      if (!current[name]) {
        return current
      }

      const next = { ...current }
      delete next[name]
      return next
    })

    // Disparo da busca de CEP: somente campos com mask/validator "cep",
    // somente com 8 dígitos válidos (CEP incompleto não dispara).
    if (!cepLookup) return
    if (!camposCep.some((f) => f.name === name)) return
    const cep = normalizarCep(value)
    if (cep === null) {
      ultimoCepConsultado.current.delete(name)
      return
    }
    if (ultimoCepConsultado.current.get(name) === cep) return
    ultimoCepConsultado.current.set(name, cep)
    void executarBuscaCep(cep)
  }

  const handleSubmit = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault()

    const validationErrors = validateDynamicForm(fields, values)
    setErrors(validationErrors)

    if (Object.keys(validationErrors).length > 0) {
      return
    }

    await onSubmit(values)
  }

  return (
    <Paper
      component="form"
      onSubmit={handleSubmit}
      noValidate
      elevation={0}
      sx={{
        p: { xs: 2, md: 3 },
        border: "1px solid",
        borderColor: "divider",
      }}
    >
      <Stack spacing={3}>
        {title && (
          <Typography variant="h6" fontWeight={800}>
            {title}
          </Typography>
        )}

        {successMessage && (
          <Alert severity="success">{successMessage}</Alert>
        )}

        {Object.keys(errors).length > 0 && (
          <Alert severity="error">
            Revise os campos destacados antes de continuar.
          </Alert>
        )}

        <Box
          sx={{
            display: "grid",
            gridTemplateColumns: {
              xs: "1fr",
              md: `repeat(${columns}, minmax(0, 1fr))`,
            },
            gap: 2,
          }}
        >
          {fields.map((field) => (
            <Box
              key={field.name}
              sx={{
                gridColumn: field.fullWidth ? "1 / -1" : "auto",
              }}
            >
              <Field
                field={resolverMinDateDinamico(field, values)}
                value={values[field.name] ?? ""}
                error={errors[field.name]}
                loading={loading}
                onChange={updateValue}
              />
            </Box>
          ))}
        </Box>

        {buscaCepAtiva && (
          <Alert severity="info" sx={{ py: 0 }}>
            Buscando endereço pelo CEP...
          </Alert>
        )}

        <Stack direction="row" spacing={2}>
          <Button
            type="submit"
            variant="contained"
            size="large"
            disabled={loading}
            startIcon={
              loading ? (
                <CircularProgress size={20} color="inherit" />
              ) : undefined
            }
          >
            {displaySubmitLabel}
          </Button>

          {onCancel && (
            <Button
              type="button"
              variant="outlined"
              size="large"
              disabled={loading}
              onClick={onCancel}
            >
              {cancelLabel}
            </Button>
          )}
        </Stack>
      </Stack>

      <Dialog
        open={confirmacaoCep !== null}
        onClose={() => setConfirmacaoCep(null)}
      >
        <DialogTitle>Endereço já preenchido</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Este formulário já possui valores nestes campos. Deseja
            sobrescrevê-los com o endereço encontrado para o CEP digitado?
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmacaoCep(null)}>Manter valores</Button>
          <Button
            variant="contained"
            onClick={() => {
              if (confirmacaoCep) {
                aplicarResultado(confirmacaoCep.resultado, true)
              }
              setConfirmacaoCep(null)
            }}
          >
            Sobrescrever
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  )
}
