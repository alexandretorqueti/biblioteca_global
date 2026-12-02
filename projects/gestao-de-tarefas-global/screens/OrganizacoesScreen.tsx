/**
 * OrganizacoesScreen — gestão de organizações (gestao-de-tarefas-global —
 * macro #10, subtarefa 2). Tela custom do registry (componentId próprio),
 * registrada em screens/registry.ts e exposta no menu com roleFilter
 * ['admin'] tanto no projeto (admin da organização) quanto na sessão master
 * (entry em projects/biblioteca-global/config.ts — decisão documentada na
 * evidência da subtarefa).
 *
 * Contratos (subtarefa 1 — GestaoOrganizacoesController):
 * - GET  `/:slug/admin/organizacoes`       → { papelDaSessao, organizacoes }
 *   (master vê todas; admin da organização vê apenas a própria);
 * - POST `/:slug/admin/organizacoes`       BOOTSTRAP MASTER: cria organização
 *   + designa o primeiro admin (body: nome, descricao?, admin:
 *   {usuarioId, nome, email, telefone?, cpf?}) → 201 { organizacaoId,
 *   colaborador }. Não-master → 403 literal.
 * - GET  `/:slug/admin/usuarios-candidatos?q=` busca core.usuarios ativos
 *   (id/username/nome/email) — disponível ao master (bootstrap) e ao admin.
 *
 * O prefixo `:slug` é o slug da SESSÃO autenticada (o token carrega o
 * projeto; o guard trata a fronteira master): em sessão master a rota vira
 * `/biblioteca-global/admin/...` — exatamente como documentado no
 * EscopoGestaoOrganizacoesPorSlugGuard.
 *
 * Convenções (espelham DashboardScreen/VisoesTarefasScreen):
 * - UI não fala HTTP diretamente: tudo pelo `bundle.http` do useApi;
 * - `useRef` de montagem para não setState após desmontar;
 * - parsing tolerante (objeto com chave `organizacoes`, `{ items }` ou array);
 * - MUI Grid v2 com `size={{xs,md}}`, alvos de toque ≥44px, Dialog
 *   `fullWidth maxWidth="sm"` sem min-width fixo (viewport ~360px);
 * - estados carregando/vazio/erro com mensagem LITERAL da API +
 *   "Tentar novamente";
 * - validações de cliente espelham o dto (telefone/CPF) — o servidor é a
 *   autoridade e suas mensagens aparecem intactas.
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
  Grid,
  Paper,
  Stack,
  TextField,
  Typography,
} from "@mui/material"
import { AddRounded, PersonAddAltRounded, RefreshRounded, SearchRounded } from "@mui/icons-material"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"
import type { CustomScreenComponent } from "@biblioteca-global/ui"

export const componentId = "gestao-de-tarefas-global-organizacoes"

const SLUG = "gestao-de-tarefas-global"

// ============================================================================
// Tipos das respostas (espelham a subtarefa 1 — sem import de apps)
// ============================================================================

type Organizacao = {
  id: number
  nome: string
  descricao: string | null
  ativa: boolean
}

type PapelSessao = "master" | "admin"

type CandidatoUsuario = {
  id: number
  username: string
  nome: string
  email: string
}

// ============================================================================
// Helpers tolerantes (mesmo idioma das outras telas do projeto)
// ============================================================================

const CPF_RE = /^\d{3}\.\d{3}\.\d{3}-\d{2}$/
const TELEFONE_RE = /^\+?[\d\s()-]{8,20}$/

/** Aceita `{ organizacoes }`, `{ items }` ou array cru. */
function comoOrganizacoes(bruto: unknown): Organizacao[] {
  if (Array.isArray(bruto)) return bruto as Organizacao[]
  if (bruto && typeof bruto === "object") {
    const obj = bruto as { organizacoes?: unknown; items?: unknown }
    for (const candidato of [obj.organizacoes, obj.items]) {
      if (Array.isArray(candidato)) return candidato as Organizacao[]
    }
  }
  return []
}

function comoPapel(bruto: unknown): PapelSessao | null {
  if (bruto && typeof bruto === "object") {
    const papel = (bruto as { papelDaSessao?: unknown }).papelDaSessao
    if (papel === "master" || papel === "admin") return papel
  }
  return null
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
// Formulário de criação (master): organização + primeiro admin + busca
// ============================================================================

type EstadoForm = {
  nome: string
  descricao: string
  adminNome: string
  adminEmail: string
  adminTelefone: string
  adminCpf: string
  adminUsuarioId: number | null
}

const FORM_VAZIO: EstadoForm = {
  nome: "",
  descricao: "",
  adminNome: "",
  adminEmail: "",
  adminTelefone: "",
  adminCpf: "",
  adminUsuarioId: null,
}

/** Validações locais espelhando o dto (texto literal do schema). O servidor revalida. */
function validarForm(f: EstadoForm): string | null {
  if (f.nome.trim().length === 0) return "Nome é obrigatório"
  if (f.adminNome.trim().length === 0) return "Nome é obrigatório"
  if (f.adminEmail.trim().length === 0) return "E-mail inválido"
  if (!/^\S+@\S+\.\S+$/.test(f.adminEmail.trim())) return "E-mail inválido"
  if (f.adminTelefone.trim() && !TELEFONE_RE.test(f.adminTelefone.trim())) {
    return "Telefone inválido — use dígitos (opcionalmente +, espaços, parênteses e hífen)"
  }
  if (f.adminCpf.trim() && !CPF_RE.test(f.adminCpf.trim())) {
    return "CPF deve usar a máscara 000.000.000-00"
  }
  if (f.adminUsuarioId === null) {
    return "Selecione o usuário da plataforma que será o primeiro admin"
  }
  return null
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
        <Alert severity="error" data-testid="orgs-busca-erro">
          {erro}
        </Alert>
      )}
      {consultou && !erro && resultados.length === 0 && !buscando && (
        <Typography variant="body2" color="text.secondary">
          Nenhum usuário ativo encontrado para "{termo.trim()}".
        </Typography>
      )}
      {resultados.length > 0 && (
        <Stack spacing={0.75} data-testid="orgs-busca-resultados">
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

const OrganizacoesScreen: CustomScreenComponent = function OrganizacoesScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()

  // Prefixo = slug da SESSÃO autenticada: em master (`biblioteca-global`) as
  // rotas admin resolvem contra o escopo do token (o guard da subtarefa 1
  // trata a fronteira); no projeto, `gestao-de-tarefas-global`.
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`

  const [papel, setPapel] = useState<PapelSessao | null>(null)
  const [organizacoes, setOrganizacoes] = useState<Organizacao[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)

  const [formAberto, setFormAberto] = useState(false)
  const [form, setForm] = useState<EstadoForm>(FORM_VAZIO)
  const [erroForm, setErroForm] = useState<string | null>(null)
  const [sucesso, setSucesso] = useState<string | null>(null)
  const [salvando, setSalvando] = useState(false)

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
      const res = await bundle.http.request<unknown>("GET", `${prefixo}/admin/organizacoes`, {
        auth: "access",
      })
      if (!mounted.current) return
      setOrganizacoes(comoOrganizacoes(res))
      setPapel(comoPapel(res) ?? "admin")
    } catch (erro) {
      if (mounted.current) setErroCarga(mensagemErro(erro))
    } finally {
      if (mounted.current) setCarregando(false)
    }
  }, [bundle, prefixo])

  useEffect(() => {
    void carregar()
  }, [carregar])

  const setCampo =
    (campo: keyof EstadoForm) =>
    (valor: string | number | null): void => {
      setForm((prev) => ({ ...prev, [campo]: valor }))
    }

  const abrirForm = (): void => {
    setForm(FORM_VAZIO)
    setErroForm(null)
    setFormAberto(true)
  }

  const fecharForm = (): void => {
    if (salvando) return
    setFormAberto(false)
    setErroForm(null)
  }

  /** POST bootstrap (master): organização + primeiro admin designado. */
  const criar = useCallback(async () => {
    if (!bundle || salvando) return
    const invalida = validarForm(form)
    if (invalida) {
      setErroForm(invalida)
      return
    }
    const corpo: Record<string, unknown> = {
      nome: form.nome.trim(),
      admin: {
        usuarioId: form.adminUsuarioId,
        nome: form.adminNome.trim(),
        email: form.adminEmail.trim(),
        ...(form.adminTelefone.trim() ? { telefone: form.adminTelefone.trim() } : {}),
        ...(form.adminCpf.trim() ? { cpf: form.adminCpf.trim() } : {}),
      },
    }
    if (form.descricao.trim()) corpo.descricao = form.descricao.trim()
    setSalvando(true)
    setErroForm(null)
    try {
      await bundle.http.request("POST", `${prefixo}/admin/organizacoes`, {
        auth: "access",
        body: corpo,
      })
      if (!mounted.current) return
      setSucesso(`Organização "${form.nome.trim()}" criada com o primeiro admin vinculado.`)
      setFormAberto(false)
      setForm(FORM_VAZIO)
      void carregar()
    } catch (erro) {
      // 403 (não-master), 400 (campos inválidos), 404 (usuário inexistente) —
      // mensagem LITERAL do servidor, sempre.
      if (mounted.current) setErroForm(mensagemErro(erro))
    } finally {
      if (mounted.current) setSalvando(false)
    }
  }, [bundle, form, prefixo, salvando, carregar])

  const ehMaster = papel === "master"

  // ============================================================================
  // Render
  // ============================================================================

  if (carregando && organizacoes.length === 0) {
    return (
      <Box
        sx={{ display: "flex", flexDirection: "column", alignItems: "center", py: 8, gap: 2 }}
        data-testid="orgs-carregando"
      >
        <CircularProgress size={36} />
        <Typography color="text.secondary">Carregando organizações...</Typography>
      </Box>
    )
  }

  return (
    <Stack spacing={2}>
      <Stack direction="row" spacing={1} alignItems="center">
        <Typography variant="h5" sx={{ flexGrow: 1 }}>
          Organizações
        </Typography>
        {ehMaster && (
          <Button
            variant="contained"
            startIcon={<AddRounded />}
            onClick={abrirForm}
            sx={{ minHeight: 44 }}
            data-testid="orgs-nova"
          >
            Nova organização
          </Button>
        )}
        <Button
          size="small"
          variant="outlined"
          startIcon={<RefreshRounded />}
          onClick={() => void carregar()}
          disabled={carregando}
          sx={{ minHeight: 44 }}
          data-testid="orgs-atualizar"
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
          data-testid="orgs-erro"
        >
          {erroCarga}
        </Alert>
      )}

      {sucesso && (
        <Alert severity="success" onClose={() => setSucesso(null)} data-testid="orgs-sucesso">
          {sucesso}
        </Alert>
      )}

      {!ehMaster && !erroCarga && (
        <Alert severity="info" data-testid="orgs-hint-admin">
          A criação de organizações é exclusiva do master da plataforma (sessão
          biblioteca-global). Aqui você vê apenas a sua organização.
        </Alert>
      )}

      {ehMaster && !erroCarga && organizacoes.length === 0 && !carregando ? (
        <Alert severity="success" data-testid="orgs-vazio">
          Nenhuma organização cadastrada ainda. Use "Nova organização" para criar
          a primeira com seu admin.
        </Alert>
      ) : (
        <Grid container spacing={1.5}>
          {organizacoes.map((org) => (
            <Grid key={org.id} size={{ xs: 12, md: 6 }}>
              <Paper variant="outlined" sx={{ p: 2 }} data-testid={`org-item-${org.id}`}>
                <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                  <Typography variant="h6" sx={{ flexGrow: 1, overflowWrap: "anywhere" }}>
                    {org.nome}
                  </Typography>
                  <Chip size="small" label={org.ativa ? "Ativa" : "Inativa"} color={org.ativa ? "success" : "default"} />
                </Stack>
                <Typography variant="body2" color="text.secondary">
                  ID {org.id}
                  {org.descricao ? ` · ${org.descricao}` : ""}
                </Typography>
              </Paper>
            </Grid>
          ))}
        </Grid>
      )}

      {/* Diálogo de bootstrap (master): organização + primeiro admin */}
      <Dialog open={formAberto} onClose={fecharForm} fullWidth maxWidth="sm">
        <DialogTitle>Nova organização</DialogTitle>
        <DialogContent>
          <Stack spacing={1.75} sx={{ pt: 0.5 }}>
            {erroForm && (
              <Alert severity="error" data-testid="orgs-form-erro">
                {erroForm}
              </Alert>
            )}
            <TextField
              label="Nome da organização"
              value={form.nome}
              onChange={(e) => setCampo("nome")(e.target.value)}
              size="small"
              fullWidth
              required
              disabled={salvando}
            />
            <TextField
              label="Descrição (opcional)"
              value={form.descricao}
              onChange={(e) => setCampo("descricao")(e.target.value)}
              size="small"
              fullWidth
              multiline
              minRows={2}
              disabled={salvando}
            />

            <Typography variant="subtitle1" fontWeight={700}>
              Primeiro admin da organização
            </Typography>
            <BuscaUsuario
              prefixo={prefixo}
              rotulo="Usuário da plataforma (busque e selecione)"
              aoSelecionar={(u) => {
                setForm((prev) => ({
                  ...prev,
                  adminUsuarioId: u.id,
                  adminNome: prev.adminNome || u.nome,
                  adminEmail: prev.adminEmail || u.email,
                }))
              }}
            />
            {form.adminUsuarioId !== null && (
              <Chip
                icon={<PersonAddAltRounded />}
                color="primary"
                label={`Admin: usuário #${form.adminUsuarioId}`}
                data-testid="orgs-admin-selecionado"
                sx={{ alignSelf: "flex-start", minHeight: 32 }}
              />
            )}
            <TextField
              label="Nome completo do admin"
              value={form.adminNome}
              onChange={(e) => setCampo("adminNome")(e.target.value)}
              size="small"
              fullWidth
              required
              disabled={salvando}
            />
            <TextField
              label="E-mail do admin"
              value={form.adminEmail}
              onChange={(e) => setCampo("adminEmail")(e.target.value)}
              size="small"
              fullWidth
              required
              disabled={salvando}
            />
            <Grid container spacing={1}>
              <Grid size={{ xs: 12, md: 6 }}>
                <TextField
                  label="Telefone (opcional)"
                  value={form.adminTelefone}
                  onChange={(e) => setCampo("adminTelefone")(e.target.value)}
                  size="small"
                  fullWidth
                  disabled={salvando}
                  helperText="Ex.: +55 (11) 99999-9999"
                />
              </Grid>
              <Grid size={{ xs: 12, md: 6 }}>
                <TextField
                  label="CPF (opcional)"
                  value={form.adminCpf}
                  onChange={(e) => setCampo("adminCpf")(e.target.value)}
                  size="small"
                  fullWidth
                  disabled={salvando}
                  helperText="000.000.000-00"
                />
              </Grid>
            </Grid>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={fecharForm} disabled={salvando} sx={{ minHeight: 44 }}>
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void criar()}
            disabled={salvando}
            sx={{ minHeight: 44 }}
            startIcon={salvando ? <CircularProgress size={16} color="inherit" /> : undefined}
          >
            Criar organização
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  )
}

export default OrganizacoesScreen
