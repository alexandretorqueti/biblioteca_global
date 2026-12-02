/**
 * ColaboradoresScreen — gestão de colaboradores da organização (gestao-de-
 * tarefas-global — macro #10, subtarefa 2). Tela custom do registry
 * (componentId próprio), registrada em screens/registry.ts e exposta no menu
 * do projeto com roleFilter ['admin'] (os endpoints admin/colaboradores são
 * exclusivos do admin da organização — gerente/colaborador não veem a tela).
 *
 * Contratos (subtarefa 1 — GestaoOrganizacoesController):
 * - GET    `/:slug/admin/colaboradores`              lista da organização da sessão (array cru);
 * - POST   `/:slug/admin/colaboradores`              cadastro (organizacaoId FORÇADO pela sessão — body nunca escolhe organização);
 * - PUT    `/:slug/admin/colaboradores/:id`          edição parcial (somente campos alterados);
 * - PUT    `/:slug/admin/colaboradores/:id/usuario`  vínculo {usuarioId} ou desvínculo {usuarioId: null};
 * - GET    `/:slug/admin/usuarios-candidatos?q=`     busca core.usuarios ativos (id/username/nome/email).
 *
 * Mensagens literais do servidor em 409 (duplicidade de vínculo ativo por
 * organização/usuário), 404 (colaborador fora da organização) e 400
 * (organização divergente no body / campo inválido) — a UI nunca reescreve.
 *
 * Convenções (espelham DashboardScreen/VisoesTarefasScreen):
 * - UI não fala HTTP diretamente: tudo pelo `bundle.http` do useApi;
 * - `useRef` de montagem; parsing tolerante (array cru ou `{ items }`);
 * - MUI Grid v2 `size={{xs,md}}`, alvos ≥44px, Dialog sem min-width fixo
 *   (layout íntegro em ~360px);
 * - estados carregando/vazio/erro com "Tentar novamente".
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Grid,
  Paper,
  Stack,
  Switch,
  TextField,
  Typography,
} from "@mui/material"
import {
  AddRounded,
  EditRounded,
  LinkOffRounded,
  LinkRounded,
  RefreshRounded,
  SearchRounded,
} from "@mui/icons-material"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"
import type { CustomScreenComponent } from "@biblioteca-global/ui"

export const componentId = "gestao-de-tarefas-global-colaboradores"

const SLUG = "gestao-de-tarefas-global"

// ============================================================================
// Tipos (espelham `linhaColaborador`/candidatos da subtarefa 1)
// ============================================================================

type Colaborador = {
  id: number
  organizacaoId: number
  nome: string
  email: string
  telefone: string | null
  cpf: string | null
  ativo: boolean
  usuarioId: number | null
}

type CandidatoUsuario = {
  id: number
  username: string
  nome: string
  email: string
}

// ============================================================================
// Helpers tolerantes
// ============================================================================

const CPF_RE = /^\d{3}\.\d{3}\.\d{3}-\d{2}$/
const TELEFONE_RE = /^\+?[\d\s()-]{8,20}$/

function comoLista(bruto: unknown): Colaborador[] {
  if (Array.isArray(bruto)) {
    return (bruto as Colaborador[]).map((c) => ({
      ...c,
      id: Number(c.id),
      organizacaoId: Number(c.organizacaoId),
      usuarioId: c.usuarioId == null ? null : Number(c.usuarioId),
    }))
  }
  if (bruto && typeof bruto === "object") {
    const items = (bruto as { items?: unknown }).items
    if (Array.isArray(items)) return comoLista(items)
  }
  return []
}

function comoCandidatos(bruto: unknown): CandidatoUsuario[] {
  if (Array.isArray(bruto)) {
    return (bruto as CandidatoUsuario[]).map((u) => ({
      id: Number(u.id),
      username: String(u.username ?? ""),
      nome: String(u.nome ?? ""),
      email: String(u.email ?? ""),
    }))
  }
  if (bruto && typeof bruto === "object") {
    const items = (bruto as { items?: unknown }).items
    if (Array.isArray(items)) return comoCandidatos(items)
  }
  return []
}

function mensagemErro(erro: unknown): string {
  return erro instanceof Error && erro.message
    ? erro.message
    : "Não foi possível completar a operação."
}

// ============================================================================
// Formulários (dto em camelCase — organizacaoId NUNCA entra no body)
// ============================================================================

type EstadoForm = {
  nome: string
  email: string
  telefone: string
  cpf: string
  ativo: boolean
  usuarioId: number | null
}

const FORM_VAZIO: EstadoForm = {
  nome: "",
  email: "",
  telefone: "",
  cpf: "",
  ativo: true,
  usuarioId: null,
}

function estadoDe(colab: Colaborador): EstadoForm {
  return {
    nome: colab.nome,
    email: colab.email,
    telefone: colab.telefone ?? "",
    cpf: colab.cpf ?? "",
    ativo: Boolean(colab.ativo),
    usuarioId: colab.usuarioId,
  }
}

/** Validações locais espelhando o dto (texto literal do schema). */
function validarForm(f: EstadoForm): string | null {
  if (f.nome.trim().length === 0) return "Nome é obrigatório"
  if (!/^\S+@\S+\.\S+$/.test(f.email.trim())) return "E-mail inválido"
  if (f.telefone.trim() && !TELEFONE_RE.test(f.telefone.trim())) {
    return "Telefone inválido — use dígitos (opcionalmente +, espaços, parênteses e hífen)"
  }
  if (f.cpf.trim() && !CPF_RE.test(f.cpf.trim())) {
    return "CPF deve usar a máscara 000.000.000-00"
  }
  return null
}

/** Diff parcial para PUT — só campos alterados (dto exige ao menos um). */
function diffParaAtualizar(original: EstadoForm, atual: EstadoForm): Record<string, unknown> {
  const corpo: Record<string, unknown> = {}
  if (atual.nome.trim() !== original.nome.trim()) corpo.nome = atual.nome.trim()
  if (atual.email.trim() !== original.email.trim()) corpo.email = atual.email.trim()
  if (atual.telefone.trim() !== original.telefone.trim()) corpo.telefone = atual.telefone.trim()
  if (atual.cpf.trim() !== original.cpf.trim()) corpo.cpf = atual.cpf.trim()
  if (atual.ativo !== original.ativo) corpo.ativo = atual.ativo
  return corpo
}

/** Bloco de busca de usuários (GET `:slug/admin/usuarios-candidatos?q=`). */
function BuscaUsuario({
  prefixo,
  rotulo,
  aoSelecionar,
}: {
  prefixo: string
  rotulo: string
  aoSelecionar: (usuario: CandidatoUsuario) => void
}): ReactNode {
  const bundle = useApi()
  const [termo, setTermo] = useState("")
  const [resultados, setResultados] = useState<CandidatoUsuario[]>([])
  const [buscando, setBuscando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const [consultou, setConsultou] = useState(false)

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const buscar = useCallback(async () => {
    if (!bundle) return
    if (termo.trim().length < 2) {
      // Mesma barreira do service — evita chamada que morreria em 400.
      setErro("A busca de usuários vinculáveis exige ao menos 2 caracteres.")
      setResultados([])
      setConsultou(true)
      return
    }
    setBuscando(true)
    setErro(null)
    try {
      const res = await bundle.http.request<unknown>("GET", `${prefixo}/admin/usuarios-candidatos`, {
        auth: "access",
        query: { q: termo.trim() },
      })
      if (!mounted.current) return
      setResultados(comoCandidatos(res))
      setConsultou(true)
    } catch (e) {
      if (mounted.current) {
        setErro(mensagemErro(e))
        setResultados([])
        setConsultou(true)
      }
    } finally {
      if (mounted.current) setBuscando(false)
    }
  }, [bundle, prefixo, termo])

  return (
    <Stack spacing={1}>
      <Typography variant="subtitle2">{rotulo}</Typography>
      <Stack direction="row" spacing={1} alignItems="flex-start">
        <TextField
          label="Buscar usuário (nome, username ou e-mail)"
          value={termo}
          onChange={(e) => setTermo(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              void buscar()
            }
          }}
          size="small"
          fullWidth
          disabled={buscando}
          sx={{ minWidth: 0 }}
        />
        <Button
          variant="outlined"
          startIcon={buscando ? <CircularProgress size={16} /> : <SearchRounded />}
          onClick={() => void buscar()}
          disabled={buscando}
          sx={{ minHeight: 44, flexShrink: 0 }}
        >
          Buscar
        </Button>
      </Stack>
      {erro && (
        <Alert severity="error" data-testid="cols-busca-erro">
          {erro}
        </Alert>
      )}
      {consultou && !erro && resultados.length === 0 && !buscando && (
        <Typography variant="body2" color="text.secondary">
          Nenhum usuário ativo encontrado para "{termo.trim()}".
        </Typography>
      )}
      {resultados.length > 0 && (
        <Stack spacing={0.75} data-testid="cols-busca-resultados">
          {resultados.map((u) => (
            <Button
              key={u.id}
              variant="outlined"
              onClick={() => aoSelecionar(u)}
              sx={{ minHeight: 44, textTransform: "none", whiteSpace: "normal", textAlign: "left" }}
            >
              <Stack spacing={0}>
                <Typography variant="body2" fontWeight={700}>
                  {u.nome || u.username}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  #{u.id} · {u.username} · {u.email}
                </Typography>
              </Stack>
            </Button>
          ))}
        </Stack>
      )}
    </Stack>
  )
}

// ============================================================================
// Componente
// ============================================================================

type DialogAberto =
  | { tipo: "criar" }
  | { tipo: "editar"; colaborador: Colaborador }
  | { tipo: "vincular"; colaborador: Colaborador }
  | null

const ColaboradoresScreen: CustomScreenComponent = function ColaboradoresScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()

  // Rotas de colaboradores só existem no slug do projeto (exigirSlugDoProjeto
  // — subtarefa 1); o prefixo segue o slug da sessão, que É o do projeto
  // quando a tela é alcançada pelo menu (roleFilter admin).
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`

  const [colaboradores, setColaboradores] = useState<Colaborador[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)
  const [sucesso, setSucesso] = useState<string | null>(null)

  const [dialog, setDialog] = useState<DialogAberto>(null)
  const [form, setForm] = useState<EstadoForm>(FORM_VAZIO)
  const [original, setOriginal] = useState<EstadoForm>(FORM_VAZIO)
  const [erroForm, setErroForm] = useState<string | null>(null)
  const [salvando, setSalvando] = useState(false)
  const [desvinculandoId, setDesvinculandoId] = useState<number | null>(null)

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const carregar = useCallback(async () => {
    if (!bundle) return
    setCarregando(true)
    setErroCarga(null)
    try {
      const res = await bundle.http.request<unknown>("GET", `${prefixo}/admin/colaboradores`, {
        auth: "access",
      })
      if (mounted.current) setColaboradores(comoLista(res))
    } catch (erro) {
      if (mounted.current) setErroCarga(mensagemErro(erro))
    } finally {
      if (mounted.current) setCarregando(false)
    }
  }, [bundle, prefixo])

  useEffect(() => {
    void carregar()
  }, [carregar])

  const fecharDialog = (): void => {
    if (salvando) return
    setDialog(null)
    setErroForm(null)
  }

  const abrirCriar = (): void => {
    setForm(FORM_VAZIO)
    setErroForm(null)
    setDialog({ tipo: "criar" })
  }

  const abrirEditar = (colab: Colaborador): void => {
    const estado = estadoDe(colab)
    setForm(estado)
    setOriginal(estado)
    setErroForm(null)
    setDialog({ tipo: "editar", colaborador: colab })
  }

  const abrirVincular = (colab: Colaborador): void => {
    setForm(estadoDe(colab))
    setErroForm(null)
    setDialog({ tipo: "vincular", colaborador: colab })
  }

  /** POST cadastro / PUT edição parcial — corpo camelCase, SEM organizacaoId. */
  const salvar = useCallback(async () => {
    if (!bundle || !dialog || salvando) return
    setSalvando(true)
    setErroForm(null)
    try {
      if (dialog.tipo === "criar") {
        const invalida = validarForm(form)
        if (invalida) {
          if (mounted.current) {
            setErroForm(invalida)
            setSalvando(false)
          }
          return
        }
        const corpo: Record<string, unknown> = {
          nome: form.nome.trim(),
          email: form.email.trim(),
          ativo: form.ativo,
          ...(form.telefone.trim() ? { telefone: form.telefone.trim() } : {}),
          ...(form.cpf.trim() ? { cpf: form.cpf.trim() } : {}),
          ...(form.usuarioId !== null ? { usuarioId: form.usuarioId } : {}),
        }
        await bundle.http.request("POST", `${prefixo}/admin/colaboradores`, {
          auth: "access",
          body: corpo,
        })
        if (mounted.current) setSucesso(`Colaborador "${form.nome.trim()}" cadastrado na sua organização.`)
      } else if (dialog.tipo === "editar") {
        const invalida = validarForm(form)
        if (invalida) {
          if (mounted.current) {
            setErroForm(invalida)
            setSalvando(false)
          }
          return
        }
        const corpo = diffParaAtualizar(original, form)
        if (Object.keys(corpo).length === 0) {
          if (mounted.current) {
            setErroForm("Informe ao menos um campo para atualizar")
            setSalvando(false)
          }
          return
        }
        await bundle.http.request("PUT", `${prefixo}/admin/colaboradores/${dialog.colaborador.id}`, {
          auth: "access",
          body: corpo,
        })
        if (mounted.current) setSucesso("Colaborador atualizado.")
      } else {
        // vincular — PUT dedicado; usuarioId do form vem da busca.
        if (form.usuarioId === null) {
          if (mounted.current) {
            setErroForm("Selecione um usuário da plataforma na busca acima")
            setSalvando(false)
          }
          return
        }
        await bundle.http.request(
          "PUT",
          `${prefixo}/admin/colaboradores/${dialog.colaborador.id}/usuario`,
          { auth: "access", body: { usuarioId: form.usuarioId } },
        )
        if (mounted.current) setSucesso(`Colaborador vinculado ao usuário #${form.usuarioId}.`)
      }
      if (!mounted.current) return
      setDialog(null)
      void carregar()
    } catch (erro) {
      // 409 duplicidade / 404 fora da organização / 400 organização
      // divergente ou campo inválido — mensagem LITERAL do servidor.
      if (mounted.current) setErroForm(mensagemErro(erro))
    } finally {
      if (mounted.current) setSalvando(false)
    }
  }, [bundle, dialog, form, original, prefixo, salvando, carregar])

  /** PUT desvínculo: { usuarioId: null } — registro preservado. */
  const desvincular = useCallback(
    async (colab: Colaborador) => {
      if (!bundle || desvinculandoId !== null) return
      setDesvinculandoId(colab.id)
      setErroCarga(null)
      try {
        await bundle.http.request(
          "PUT",
          `${prefixo}/admin/colaboradores/${colab.id}/usuario`,
          { auth: "access", body: { usuarioId: null } },
        )
        if (!mounted.current) return
        setSucesso(`Vínculo com o usuário removido de "${colab.nome}". O cadastro do colaborador foi preservado.`)
        void carregar()
      } catch (erro) {
        if (mounted.current) setErroCarga(mensagemErro(erro))
      } finally {
        if (mounted.current) setDesvinculandoId(null)
      }
    },
    [bundle, desvinculandoId, prefixo, carregar],
  )

  const campos = (
    <Stack spacing={1.75}>
      {erroForm && dialog?.tipo !== "vincular" && (
        <Alert severity="error" data-testid="cols-form-erro">
          {erroForm}
        </Alert>
      )}
      <TextField
        label="Nome completo"
        value={form.nome}
        onChange={(e) => setForm((p) => ({ ...p, nome: e.target.value }))}
        size="small"
        fullWidth
        required
        disabled={salvando || dialog?.tipo === "vincular"}
      />
      <TextField
        label="E-mail"
        value={form.email}
        onChange={(e) => setForm((p) => ({ ...p, email: e.target.value }))}
        size="small"
        fullWidth
        required
        disabled={salvando || dialog?.tipo === "vincular"}
      />
      <Grid container spacing={1}>
        <Grid size={{ xs: 12, md: 6 }}>
          <TextField
            label="Telefone (opcional)"
            value={form.telefone}
            onChange={(e) => setForm((p) => ({ ...p, telefone: e.target.value }))}
            size="small"
            fullWidth
            disabled={salvando || dialog?.tipo === "vincular"}
            helperText="Ex.: +55 (11) 99999-9999"
          />
        </Grid>
        <Grid size={{ xs: 12, md: 6 }}>
          <TextField
            label="CPF (opcional)"
            value={form.cpf}
            onChange={(e) => setForm((p) => ({ ...p, cpf: e.target.value }))}
            size="small"
            fullWidth
            disabled={salvando || dialog?.tipo === "vincular"}
            helperText="000.000.000-00"
          />
        </Grid>
      </Grid>
      <FormControlLabel
        control={
          <Switch
            checked={form.ativo}
            onChange={(e) => setForm((p) => ({ ...p, ativo: e.target.checked }))}
            disabled={salvando || dialog?.tipo === "vincular"}
          />
        }
        label="Ativo"
      />
    </Stack>
  )

  const dialogoAberto = dialog !== null
  const aoSelecionarUsuario = (u: CandidatoUsuario): void => {
    setForm((p) => ({ ...p, usuarioId: u.id }))
    setErroForm(null)
    if (dialog?.tipo === "criar") {
      setForm((p) => ({
        ...p,
        nome: p.nome || u.nome,
        email: p.email || u.email,
      }))
    }
  }

  // ============================================================================
  // Render
  // ============================================================================

  if (carregando && colaboradores.length === 0) {
    return (
      <Box
        sx={{ display: "flex", flexDirection: "column", alignItems: "center", py: 8, gap: 2 }}
        data-testid="cols-carregando"
      >
        <CircularProgress size={36} />
        <Typography color="text.secondary">Carregando colaboradores...</Typography>
      </Box>
    )
  }

  return (
    <Stack spacing={2}>
      <Stack direction="row" spacing={1} alignItems="center">
        <Typography variant="h5" sx={{ flexGrow: 1 }}>
          Colaboradores
        </Typography>
        <Button
          variant="contained"
          startIcon={<AddRounded />}
          onClick={abrirCriar}
          sx={{ minHeight: 44 }}
          data-testid="cols-novo"
        >
          Novo colaborador
        </Button>
        <Button
          size="small"
          variant="outlined"
          startIcon={<RefreshRounded />}
          onClick={() => void carregar()}
          disabled={carregando}
          sx={{ minHeight: 44 }}
          data-testid="cols-atualizar"
        >
          Atualizar
        </Button>
      </Stack>

      {erroCarga && (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => void carregar()} sx={{ minHeight: 36 }}>
              Tentar novamente
            </Button>
          }
          data-testid="cols-erro"
        >
          {erroCarga}
        </Alert>
      )}

      {sucesso && (
        <Alert severity="success" onClose={() => setSucesso(null)} data-testid="cols-sucesso">
          {sucesso}
        </Alert>
      )}

      {!carregando && colaboradores.length === 0 && !erroCarga ? (
        <Alert severity="success" data-testid="cols-vazio">
          Nenhum colaborador cadastrado na sua organização ainda. Use "Novo
          colaborador" para começar.
        </Alert>
      ) : (
        <Grid container spacing={1.5}>
          {colaboradores.map((colab) => (
            <Grid key={colab.id} size={{ xs: 12, md: 6 }}>
              <Paper variant="outlined" sx={{ p: 2 }} data-testid={`col-item-${colab.id}`}>
                <Stack spacing={1}>
                  <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                    <Typography variant="h6" sx={{ flexGrow: 1, overflowWrap: "anywhere" }}>
                      {colab.nome}
                    </Typography>
                    <Chip
                      size="small"
                      label={colab.ativo ? "Ativo" : "Inativo"}
                      color={colab.ativo ? "success" : "default"}
                    />
                    <Chip
                      size="small"
                      variant={colab.usuarioId !== null ? "filled" : "outlined"}
                      color={colab.usuarioId !== null ? "primary" : "warning"}
                      label={colab.usuarioId !== null ? `Vinculado #${colab.usuarioId}` : "Desvinculado"}
                      data-testid={`col-vinculo-${colab.id}`}
                    />
                  </Stack>
                  <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                    {colab.email}
                    {colab.telefone ? ` · ${colab.telefone}` : ""}
                    {colab.cpf ? ` · CPF ${colab.cpf}` : ""}
                  </Typography>
                  <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                    <Button
                      size="small"
                      variant="outlined"
                      startIcon={<EditRounded />}
                      onClick={() => abrirEditar(colab)}
                      sx={{ minHeight: 44 }}
                      data-testid={`col-editar-${colab.id}`}
                    >
                      Editar
                    </Button>
                    <Button
                      size="small"
                      variant="outlined"
                      startIcon={<LinkRounded />}
                      onClick={() => abrirVincular(colab)}
                      sx={{ minHeight: 44 }}
                      data-testid={`col-vincular-${colab.id}`}
                    >
                      {colab.usuarioId !== null ? "Trocar usuário" : "Vincular usuário"}
                    </Button>
                    {colab.usuarioId !== null && (
                      <Button
                        size="small"
                        color="error"
                        variant="outlined"
                        startIcon={
                          desvinculandoId === colab.id ? (
                            <CircularProgress size={16} />
                          ) : (
                            <LinkOffRounded />
                          )
                        }
                        onClick={() => void desvincular(colab)}
                        disabled={desvinculandoId !== null}
                        sx={{ minHeight: 44 }}
                        data-testid={`col-desvincular-${colab.id}`}
                      >
                        Desvincular
                      </Button>
                    )}
                  </Stack>
                </Stack>
              </Paper>
            </Grid>
          ))}
        </Grid>
      )}

      {/* Diálogos: criar / editar / vincular usuário */}
      <Dialog open={dialogoAberto} onClose={fecharDialog} fullWidth maxWidth="sm">
        <DialogTitle>
          {dialog?.tipo === "criar"
            ? "Novo colaborador"
            : dialog?.tipo === "editar"
              ? `Editar colaborador #${dialog.colaborador.id}`
              : dialog?.tipo === "vincular"
                ? `Vincular usuário a "${dialog.colaborador.nome}"`
                : ""}
        </DialogTitle>
        <DialogContent>
          <Box sx={{ pt: 0.5 }}>
            {dialog?.tipo === "vincular" ? (
              <Stack spacing={1.75}>
                {erroForm && (
                  <Alert severity="error" data-testid="cols-form-erro">
                    {erroForm}
                  </Alert>
                )}
                {dialog.colaborador.usuarioId !== null && (
                  <Typography variant="body2" color="text.secondary">
                    Hoje vinculado ao usuário #{dialog.colaborador.usuarioId} — selecionar outro
                    substitui o vínculo. Para remover sem trocar, use "Desvincular" no cartão do
                    colaborador.
                  </Typography>
                )}
                {form.usuarioId !== null && (
                  <Chip
                    color="primary"
                    label={`Usuário selecionado: #${form.usuarioId}`}
                    data-testid="cols-usuario-selecionado"
                    sx={{ alignSelf: "flex-start", minHeight: 32 }}
                  />
                )}
                <BuscaUsuario
                  prefixo={prefixo}
                  rotulo="Usuários da plataforma (busque e selecione)"
                  aoSelecionar={aoSelecionarUsuario}
                />
              </Stack>
            ) : (
              <>
                {campos}
                {dialog?.tipo === "criar" && (
                  <Stack spacing={1} sx={{ mt: 2 }}>
                    {form.usuarioId !== null && (
                      <Chip
                        color="primary"
                        label={`Usuário selecionado: #${form.usuarioId}`}
                        data-testid="cols-usuario-selecionado"
                        sx={{ alignSelf: "flex-start", minHeight: 32 }}
                      />
                    )}
                    <BuscaUsuario
                      prefixo={prefixo}
                      rotulo="Vincular a um usuário da plataforma (opcional)"
                      aoSelecionar={aoSelecionarUsuario}
                    />
                  </Stack>
                )}
              </>
            )}
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={fecharDialog} disabled={salvando} sx={{ minHeight: 44 }}>
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void salvar()}
            disabled={salvando}
            sx={{ minHeight: 44 }}
            data-testid="cols-salvar"
            startIcon={salvando ? <CircularProgress size={16} color="inherit" /> : undefined}
          >
            {dialog?.tipo === "criar"
              ? "Cadastrar"
              : dialog?.tipo === "editar"
                ? "Salvar alterações"
                : "Vincular"}
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  )
}

export default ColaboradoresScreen
