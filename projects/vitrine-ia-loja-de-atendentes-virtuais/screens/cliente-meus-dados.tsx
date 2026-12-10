/**
 * ClienteMeusDados — tela custom «Meus Dados» do ambiente administrativo do
 * CLIENTE da vitrine (tarefa "Ambiente Administrativo do Cliente" —
 * subtarefa 3).
 *
 * Formulário self-service do próprio perfil: nome, telefone e e-mail
 * editáveis; CPF somente leitura (mascarado pelo backend — §LGPD). Os dados
 * vêm sempre de `GET /auth/perfil` e as mudanças vão para
 * `PATCH /auth/perfil`; o destinatário é o `sub` do token em ambas as rotas
 * (nunca há parâmetro de usuário na requisição).
 *
 * Transporte: exclusivamente `AuthClient` (packages/api-client — única camada
 * HTTP) via bundle autenticado do projeto (`useApi`) — zero fetch direto na
 * UI, como em `PlanosProdutoAdmin.tsx`. Erros do backend (400 strict-DTO,
 * 409 e-mail em uso) aparecem como Alert com a mensagem preservada.
 *
 * Menu: grupo "Cliente" do config da vitrine com `roleFilter:
 * ["visualizador"]` — o perfil do cliente vinculado à compra.
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import { Alert, Box, CircularProgress, Stack, Typography } from "@mui/material"
import { DynamicForm } from "@biblioteca-global/ui"
import type { DynamicField, DynamicFormValues } from "@biblioteca-global/ui"
import { ApiClientError, AuthClient } from "@biblioteca-global/api-client"
import type {
  PerfilAtualizacaoRequest,
  PerfilProprioResponse,
} from "@biblioteca-global/shared"
import { useApi } from "../../../apps/web/src/hooks/useApi"

export const componentId = "vitrine-cliente-meus-dados"

/** Mensagem legível de erro da API (ApiClientError preserva message do back). */
function mensagemErro(erro: unknown): string {
  if (erro instanceof ApiClientError) return erro.message
  if (erro instanceof Error) return erro.message
  return "Falha inesperada"
}

/** Campos do formulário — `cpf` desabilitado (write inatingível pela API). */
const CAMPOS: DynamicField[] = [
  { name: "nome", label: "Nome", type: "text", required: true, maxLength: 150 },
  {
    name: "telefone",
    label: "Telefone",
    type: "text",
    maxLength: 30,
    helperText: "Opcional. Ex.: (11) 99999-9999",
  },
  { name: "email", label: "E-mail", type: "text", required: true, maxLength: 255 },
  {
    name: "cpf",
    label: "CPF",
    type: "text",
    disabled: true,
    helperText: "Somente leitura — o CPF não pode ser alterado aqui",
  },
]

export default function ClienteMeusDados() {
  const bundle = useApi()
  const cliente = useMemo(
    () => (bundle ? new AuthClient(bundle.http) : undefined),
    [bundle],
  )

  const [perfil, setPerfil] = useState<PerfilProprioResponse | null>(null)
  const [carregando, setCarregando] = useState(true)
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const [sucesso, setSucesso] = useState<string | null>(null)

  // Carga inicial: perfil vem SEMPRE do self-service (id = sub do token).
  useEffect(() => {
    if (!cliente) {
      setCarregando(false)
      setErro("Sessão indisponível — faça login novamente")
      return
    }
    let vivo = true
    setCarregando(true)
    cliente
      .getPerfil()
      .then((resultado) => {
        if (vivo) setPerfil(resultado)
      })
      .catch((falha: unknown) => {
        if (vivo) setErro(mensagemErro(falha))
      })
      .finally(() => {
        if (vivo) setCarregando(false)
      })
    return () => {
      vivo = false
    }
  }, [cliente])

  const valoresIniciais = useMemo<DynamicFormValues>(
    () => ({
      nome: perfil?.nome ?? "",
      telefone: perfil?.telefone ?? "",
      email: perfil?.email ?? "",
      cpf: perfil?.cpf ?? "",
    }),
    [perfil],
  )

  const salvar = useCallback(
    async (values: DynamicFormValues) => {
      if (!cliente) return
      setSalvando(true)
      setErro(null)
      setSucesso(null)
      try {
        // Whitelist explícita: cpf/username jamais saem (DTO strict do back).
        const patch: PerfilAtualizacaoRequest = {
          nome: String(values.nome ?? "").trim(),
          email: String(values.email ?? "").trim(),
        }
        const telefone = String(values.telefone ?? "").trim()
        if (telefone) patch.telefone = telefone
        const atualizado = await cliente.updatePerfil(patch)
        setPerfil(atualizado)
        setSucesso("Dados atualizados com sucesso.")
      } catch (falha: unknown) {
        setErro(mensagemErro(falha))
      } finally {
        setSalvando(false)
      }
    },
    [cliente],
  )

  return (
    <Stack spacing={2} sx={{ maxWidth: 720 }}>
      <Box>
        <Typography variant="h6" fontWeight={800}>
          Meus Dados
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Mantenha seus dados de contato atualizados para a equipe da vitrine.
        </Typography>
      </Box>

      {erro && <Alert severity="error">{erro}</Alert>}

      {carregando && !perfil ? (
        <Stack direction="row" spacing={1.5} alignItems="center">
          <CircularProgress size={22} />
          <Typography variant="body2">Carregando seus dados...</Typography>
        </Stack>
      ) : (
        perfil && (
          <DynamicForm
            fields={CAMPOS}
            initialValues={valoresIniciais}
            submitLabel="Salvar"
            loading={salvando}
            successMessage={sucesso ?? undefined}
            onSubmit={salvar}
          />
        )
      )}
    </Stack>
  )
}
