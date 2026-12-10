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
 *
 * Seção «Senha» (tarefa "Login do cliente", subtarefa 3): abaixo do
 * DynamicForm, duas vias de gestão de senha — (a) alterar com a senha atual
 * (`AuthClient.changePassword`) e (b) redefinir por código de e-mail
 * (`AuthClient.requestCode` + `AuthClient.resetPassword`). O modo é guiado por
 * `perfil.temSenha` (subtask 1): sem senha definida ⇒ título "Definir senha"
 * e via (a) oculta; com senha ⇒ "Alterar senha" + link "Esqueci minha senha".
 * Validações client-side idênticas ao AuthPanel; transporte exclusivamente
 * AuthClient (zero fetch na UI).
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Alert,
  Box,
  Button,
  Card,
  CircularProgress,
  Stack,
  TextField,
  Typography,
} from "@mui/material"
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

/** Validação client-side idêntica ao AuthPanel (mín. 8 + confirmação). */
function validarNovaSenha(nova: string, confirmacao: string): string | null {
  if (nova.length < 8) return "A senha deve ter pelo menos 8 caracteres."
  if (nova !== confirmacao) return "As senhas não coincidem."
  return null
}

interface SecaoSenhaProps {
  cliente: AuthClient
  emailPerfil: string
  temSenha: boolean
}

/**
 * Seção «Senha» — duas vias, transporte exclusivamente via AuthClient:
 * (a) `changePassword` com a senha atual, oferecida apenas quando temSenha
 *     (conta sem senha não tem "senha atual");
 * (b) `requestCode({ email })` + `resetPassword({ codigo, novaSenha })` — a
 *     API responde sempre { ok: true } sem revelar se o e-mail existe (D4) e
 *     o destinatário do código é resolvido no back pelo `sub` do token.
 * Erros do backend aparecem preservados (400 "Senha atual incorreta",
 * 401 "Código inválido ou expirado"). Feedback de sucesso sem recarregar;
 * após sucesso da via (b) os campos são limpos.
 */
function SecaoSenha({ cliente, emailPerfil, temSenha }: SecaoSenhaProps) {
  const [erro, setErro] = useState<string | null>(null)
  const [sucesso, setSucesso] = useState<string | null>(null)

  // ── via (a): alterar com a senha atual ─────────────────────────────
  const [senhaAtual, setSenhaAtual] = useState("")
  const [novaSenhaA, setNovaSenhaA] = useState("")
  const [confirmacaoA, setConfirmacaoA] = useState("")
  const [salvandoA, setSalvandoA] = useState(false)

  // ── via (b): redefinir/definir por código de e-mail ────────────────
  const [viaCodigo, setViaCodigo] = useState(!temSenha)
  const [email, setEmail] = useState(emailPerfil)
  const [codigoEnviado, setCodigoEnviado] = useState(false)
  const [enviando, setEnviando] = useState(false)
  const [codigo, setCodigo] = useState("")
  const [novaSenhaB, setNovaSenhaB] = useState("")
  const [confirmacaoB, setConfirmacaoB] = useState("")
  const [salvandoB, setSalvandoB] = useState(false)

  // O e-mail do formulário acompanha o perfil (ex.: após PATCH bem-sucedido).
  useEffect(() => {
    setEmail(emailPerfil)
  }, [emailPerfil])

  const alterar = useCallback(async () => {
    if (!senhaAtual) {
      setErro("Informe a senha atual.")
      setSucesso(null)
      return
    }
    const invalida = validarNovaSenha(novaSenhaA, confirmacaoA)
    if (invalida) {
      setErro(invalida)
      setSucesso(null)
      return
    }
    setSalvandoA(true)
    setErro(null)
    setSucesso(null)
    try {
      await cliente.changePassword({ senhaAtual, novaSenha: novaSenhaA })
      setSenhaAtual("")
      setNovaSenhaA("")
      setConfirmacaoA("")
      setSucesso("Senha alterada com sucesso.")
    } catch (falha: unknown) {
      setErro(mensagemErro(falha))
    } finally {
      setSalvandoA(false)
    }
  }, [cliente, senhaAtual, novaSenhaA, confirmacaoA])

  const enviarCodigo = useCallback(async () => {
    const alvo = email.trim()
    if (!alvo) {
      setErro("Informe o e-mail para receber o código.")
      setSucesso(null)
      return
    }
    setEnviando(true)
    setErro(null)
    setSucesso(null)
    try {
      await cliente.requestCode({ email: alvo })
      setCodigoEnviado(true)
      // Mensagem neutra — a resposta não revela se a conta existe (D4).
      setSucesso("Se o e-mail existir, você receberá um código.")
    } catch (falha: unknown) {
      setErro(mensagemErro(falha))
    } finally {
      setEnviando(false)
    }
  }, [cliente, email])

  const redefinir = useCallback(async () => {
    const invalida = validarNovaSenha(novaSenhaB, confirmacaoB)
    if (invalida) {
      setErro(invalida)
      setSucesso(null)
      return
    }
    setSalvandoB(true)
    setErro(null)
    setSucesso(null)
    try {
      await cliente.resetPassword({ codigo, novaSenha: novaSenhaB })
      setCodigo("")
      setNovaSenhaB("")
      setConfirmacaoB("")
      setCodigoEnviado(false)
      setSucesso("Senha redefinida com sucesso.")
    } catch (falha: unknown) {
      setErro(mensagemErro(falha))
    } finally {
      setSalvandoB(false)
    }
  }, [cliente, codigo, novaSenhaB, confirmacaoB])

  return (
    <Card variant="outlined" sx={{ p: 2 }} data-testid="secao-senha">
      <Typography variant="subtitle1" fontWeight={700}>
        {!temSenha ? "Definir senha" : viaCodigo ? "Redefinir senha" : "Alterar senha"}
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        {!temSenha
          ? "Sua conta ainda não possui senha — defina uma usando o código enviado por e-mail."
          : viaCodigo
            ? "Enviaremos um código de 6 dígitos para seu e-mail cadastrado."
            : "Informe a senha atual ou use um código enviado por e-mail."}
      </Typography>

      {erro && (
        <Alert severity="error" sx={{ mb: 1 }}>
          {erro}
        </Alert>
      )}
      {sucesso && (
        <Alert severity="success" sx={{ mb: 1 }}>
          {sucesso}
        </Alert>
      )}

      {temSenha && !viaCodigo && (
        <Stack spacing={1.5}>
          <TextField
            label="Senha atual"
            type="password"
            value={senhaAtual}
            onChange={(event) => setSenhaAtual(event.target.value)}
            autoComplete="current-password"
            fullWidth
          />
          <TextField
            label="Nova senha"
            type="password"
            value={novaSenhaA}
            onChange={(event) => setNovaSenhaA(event.target.value)}
            helperText="Mínimo de 8 caracteres"
            autoComplete="new-password"
            fullWidth
          />
          <TextField
            label="Confirme a senha"
            type="password"
            value={confirmacaoA}
            onChange={(event) => setConfirmacaoA(event.target.value)}
            autoComplete="new-password"
            fullWidth
          />
          <Button
            variant="contained"
            onClick={alterar}
            disabled={salvandoA}
            sx={{ alignSelf: "flex-start" }}
          >
            {salvandoA ? "Salvando..." : "Salvar nova senha"}
          </Button>
          <Button
            size="small"
            onClick={() => setViaCodigo(true)}
            sx={{ alignSelf: "flex-start", textTransform: "none" }}
          >
            Esqueci minha senha
          </Button>
        </Stack>
      )}

      {viaCodigo && (
        <Stack spacing={1.5}>
          {!codigoEnviado ? (
            <>
              <TextField
                label="E-mail"
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                helperText="Enviaremos um código de 6 dígitos para este e-mail"
                autoComplete="email"
                fullWidth
              />
              <Button
                variant="contained"
                onClick={enviarCodigo}
                disabled={enviando}
                sx={{ alignSelf: "flex-start" }}
              >
                {enviando ? "Enviando..." : "Enviar código"}
              </Button>
            </>
          ) : (
            <>
              <TextField
                label="Código de 6 dígitos"
                value={codigo}
                onChange={(event) =>
                  setCodigo(event.target.value.replace(/\D/g, "").slice(0, 6))
                }
                inputProps={{ inputMode: "numeric", maxLength: 6 }}
                autoComplete="one-time-code"
                fullWidth
              />
              <TextField
                label="Nova senha"
                type="password"
                value={novaSenhaB}
                onChange={(event) => setNovaSenhaB(event.target.value)}
                helperText="Mínimo de 8 caracteres"
                autoComplete="new-password"
                fullWidth
              />
              <TextField
                label="Confirme a senha"
                type="password"
                value={confirmacaoB}
                onChange={(event) => setConfirmacaoB(event.target.value)}
                autoComplete="new-password"
                fullWidth
              />
              <Button
                variant="contained"
                onClick={redefinir}
                disabled={salvandoB || codigo.length !== 6}
                sx={{ alignSelf: "flex-start" }}
              >
                {salvandoB ? "Salvando..." : "Redefinir senha"}
              </Button>
            </>
          )}
          {temSenha && (
            <Button
              size="small"
              onClick={() => setViaCodigo(false)}
              sx={{ alignSelf: "flex-start", textTransform: "none" }}
            >
              Voltar para alterar senha
            </Button>
          )}
        </Stack>
      )}
    </Card>
  )
}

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
        perfil &&
        cliente && (
          <>
            <DynamicForm
              fields={CAMPOS}
              initialValues={valoresIniciais}
              submitLabel="Salvar"
              loading={salvando}
              successMessage={sucesso ?? undefined}
              onSubmit={salvar}
            />
            <SecaoSenha
              cliente={cliente}
              emailPerfil={perfil.email ?? ""}
              temSenha={perfil.temSenha === true}
            />
          </>
        )
      )}
    </Stack>
  )
}
