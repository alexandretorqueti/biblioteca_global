/**
 * ContasScreen — tela custom `/contas` do Marketing Global
 * (macro #11, subtarefa 5 — REQ-F-027/REQ-NF-001).
 *
 * Gestão de contas externas sobre o cofre:
 * - lista multi-conta por tipo (duas contas YouTube coexistem — sem filtro
 *   de tipo na carga);
 * - badge de `statusCredencial` (desconectada/conectada/expirada/erro) +
 *   `verificadoEm` formatado por conta;
 * - ações: Nova conta (CRUD genérico, só label/canalTipo/scopes), Conectar
 *   (dialog com campo único de credencial), Testar conexão, Desconectar;
 * - o segredo existe por um instante: sai UMA única vez no
 *   `POST /api/contas/:id/conectar` e nunca é ecoado na tela, mantido em
 *   estado após a resposta ou gravado em storage (`credencialRef` aparece
 *   apenas como "no cofre" quando definido).
 *
 * Harness: mesmos padrões de AprovacaoScreen/ProducaoScreen — `useApi` para
 * o bundle autenticado, `useAuth` para slug/perfil, carga pelo CRUD genérico
 * paginado, ações pelos endpoints dedicados do módulo contas (seq 1–2).
 * Registro via `screens/registry.ts` (autodescoberta, sem tocar o core).
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import type { ReactNode } from "react"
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
  Divider,
  Paper,
  Stack,
  TextField,
  Typography,
} from "@mui/material"
import AddCircleOutlineRoundedIcon from "@mui/icons-material/AddCircleOutlineRounded"
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded"
import type { CustomScreenComponent } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-contas"

const SLUG = "marketingglobal"

const PAGINA_TAM = 100
const PAGINAS_MAX = 10

// ---------------------------------------------------------------------------
// Tipos (linhas camelCase do CRUD genérico — espelho de schema.ts/contas)
// ---------------------------------------------------------------------------

interface ContaRow {
  id: number
  canalTipo: string
  label: string
  scopes: string | null
  statusCredencial: string | null
  verificadoEm: string | number | Date | null
  /** PONTEIRO do cofre — usado só para habilitar ações; nunca renderizado. */
  credencialRef: string | null
}

interface Paginacao<T> {
  items?: T[]
  total?: number
}

/** Resposta do POST /api/contas/:id/conectar (ContaPublica + metadados). */
interface ResultadoConectar {
  conta?: Partial<ContaRow>
}

/** Resposta do POST /api/contas/:id/teste-conexao (status persistido). */
interface ResultadoTeste {
  status: string
  verificadoEm: string | number | Date
  motivo: string | null
}

// ---------------------------------------------------------------------------
// Vocabulário de exibência (nunca valores de segredo)
// ---------------------------------------------------------------------------

const TIPOS_CONTA: Array<{ value: string; label: string }> = [
  { value: "youtube", label: "YouTube" },
  { value: "instagram", label: "Instagram" },
  { value: "tiktok", label: "TikTok" },
  { value: "linkedin", label: "LinkedIn" },
]

const ROTULO_STATUS: Record<string, string> = {
  desconectada: "Desconectada",
  conectada: "Conectada",
  expirada: "Expirada",
  erro: "Erro",
}

const COR_STATUS: Record<string, "default" | "success" | "warning" | "error"> = {
  desconectada: "default",
  conectada: "success",
  expirada: "warning",
  erro: "error",
}

function rotuloTipo(tipo: string): string {
  return TIPOS_CONTA.find((t) => t.value === tipo)?.label ?? tipo
}

/** `verificadoEm` legível em pt-BR; ausente/inválido é "—" (honesto). */
function verificadoTexto(valor: ContaRow["verificadoEm"]): string {
  if (valor === null || valor === undefined || valor === "") return "—"
  const d = valor instanceof Date ? valor : new Date(valor)
  if (Number.isNaN(d.getTime())) return "—"
  return d.toLocaleString("pt-BR")
}

/** O ponteiro do cofre vira apenas um booleano de exibência: "no cofre". */
function temCredencial(conta: ContaRow): boolean {
  return typeof conta.credencialRef === "string" && conta.credencialRef.trim().length > 0
}

/** Mensagem legível de erro vinda do ApiClientError (details.motivo tem prioridade). */
function textoDoErro(erro: unknown): string {
  if (erro && typeof erro === "object") {
    const bruto = erro as { message?: unknown; details?: unknown }
    const d = bruto.details
    if (d && typeof d === "object") {
      const motivo = (d as { motivo?: unknown }).motivo
      if (typeof motivo === "string" && motivo.trim().length > 0) return motivo.trim()
    }
    if (typeof bruto.message === "string" && bruto.message.trim().length > 0) {
      return bruto.message.trim()
    }
    const status = (bruto as { status?: unknown }).status
    if (typeof status === "number") {
      if (status === 403) return "Somente admin gerencia contas e credenciais (403)."
      return `A API respondeu ${String(status)}.`
    }
  }
  return "Erro inesperado ao falar com a API."
}

interface Feedback {
  tipo: "ok" | "erro" | "info"
  titulo: string
}

interface ModalNovaState {
  canalTipo: string
  label: string
  scopes: string
}

/**
 * Modal do fluxo Conectar: a credencial mora AQUI enquanto o usuário digita
 * e é destruída quando o modal fecha (sucesso OU erro da resposta) — nada
 * de segredo sobrevivendo em estado, DOM ou storage após a resposta.
 */
interface ModalConectarState {
  contaId: number
  contaLabel: string
  credencial: string
}

// ---------------------------------------------------------------------------
// Linha da conta
// ---------------------------------------------------------------------------

interface CartaoContaProps {
  conta: ContaRow
  ehAdmin: boolean
  ocupado: boolean
  onConectar: (conta: ContaRow) => void
  onTestar: (conta: ContaRow) => void
  onDesconectar: (conta: ContaRow) => void
}

function CartaoConta({ conta, ehAdmin, ocupado, onConectar, onTestar, onDesconectar }: CartaoContaProps) {
  const status = conta.statusCredencial ?? "desconectada"
  const cor = COR_STATUS[status] ?? "default"
  const refNoCofre = temCredencial(conta)
  // Habilita/desabilita por status: reconectar só faz sentido fora de
  // "conectada"; testar/desconectar exigem ponteiro no cofre.
  const podeConectar = ehAdmin && status !== "conectada" && !ocupado
  const podeTestar = ehAdmin && refNoCofre && !ocupado
  const podeDesconectar = ehAdmin && refNoCofre && !ocupado

  return (
    <Paper variant="outlined" data-testid={`cartao-conta-${String(conta.id)}`} sx={{ p: 1.5 }}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700, wordBreak: "break-word" }} data-testid={`rotulo-conta-${String(conta.id)}`}>
          {conta.label}
        </Typography>
        <Chip
          size="small"
          label={ROTULO_STATUS[status] ?? status}
          color={cor === "error" ? "error" : cor}
          data-testid={`badge-status-${String(conta.id)}`}
          sx={{ height: 22, fontWeight: 700 }}
        />
      </Stack>
      <Stack direction="row" spacing={1.5} sx={{ mt: 0.5, flexWrap: "wrap", gap: 0.5 }} alignItems="center">
        <Typography variant="caption" color="text.secondary" data-testid={`tipo-conta-${String(conta.id)}`}>
          Tipo: {rotuloTipo(conta.canalTipo)}
        </Typography>
        <Typography variant="caption" color="text.secondary" data-testid={`verificado-conta-${String(conta.id)}`}>
          Verificado em: {verificadoTexto(conta.verificadoEm)}
        </Typography>
        {refNoCofre ? (
          <Chip
            size="small"
            variant="outlined"
            label="no cofre"
            data-testid={`cofre-conta-${String(conta.id)}`}
            sx={{ height: 20, fontSize: 11 }}
          />
        ) : null}
      </Stack>
      {conta.scopes ? (
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.25 }} data-testid={`scopes-conta-${String(conta.id)}`}>
          Scopes: {conta.scopes}
        </Typography>
      ) : null}
      <Stack direction="row" spacing={1} sx={{ mt: 1 }} alignItems="center">
        <Button
          size="small"
          variant={status === "conectada" ? "outlined" : "contained"}
          disabled={!podeConectar}
          onClick={() => onConectar(conta)}
          data-testid={`botao-conectar-${String(conta.id)}`}
          sx={{ minHeight: 40 }}
        >
          Conectar
        </Button>
        <Button
          size="small"
          variant="outlined"
          disabled={!podeTestar}
          onClick={() => onTestar(conta)}
          data-testid={`botao-testar-${String(conta.id)}`}
          sx={{ minHeight: 40 }}
        >
          Testar conexão
        </Button>
        <Button
          size="small"
          color="error"
          variant="outlined"
          disabled={!podeDesconectar}
          onClick={() => onDesconectar(conta)}
          data-testid={`botao-desconectar-${String(conta.id)}`}
          sx={{ minHeight: 40 }}
        >
          Desconectar
        </Button>
      </Stack>
    </Paper>
  )
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

const ContasScreen: CustomScreenComponent = function ContasScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`
  /** Endpoints de credencial são admin-only no back (@Roles("admin")). */
  const ehAdmin = auth?.projeto?.perfil === "admin"

  const [contas, setContas] = useState<ContaRow[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  /** "nova" | conectar-<id> | testar-<id> | desconectar-<id>. */
  const [ocupado, setOcupado] = useState<string | null>(null)

  const [modalNova, setModalNova] = useState<ModalNovaState | null>(null)
  const [modalConectar, setModalConectar] = useState<ModalConectarState | null>(null)

  // ---- Carga (CRUD genérico do escopo — leitura; escrita de credencial não passa daqui)

  const carregar = useCallback(async () => {
    if (!bundle) {
      setCarregando(false)
      setErroCarga("Sessão indisponível — faça login para gerenciar contas.")
      return
    }
    setCarregando(true)
    setErroCarga(null)
    try {
      const acumulo: ContaRow[] = []
      for (let pagina = 1; pagina <= PAGINAS_MAX; pagina++) {
        const resposta = await bundle.http.request<Paginacao<ContaRow>>(
          "GET",
          `${prefixo}/contas`,
          { query: { page: pagina, pageSize: PAGINA_TAM }, auth: "access" },
        )
        const lote = resposta?.items ?? []
        acumulo.push(...lote)
        const total = typeof resposta?.total === "number" ? resposta.total : acumulo.length
        if (lote.length === 0 || acumulo.length >= total) break
      }
      // Mais recentes primeiro; multi-conta por tipo convive naturalmente.
      acumulo.sort((a, b) => Number(b.id) - Number(a.id))
      setContas(acumulo)
    } catch (erro) {
      setErroCarga(textoDoErro(erro))
    } finally {
      setCarregando(false)
    }
  }, [bundle, prefixo])

  useEffect(() => {
    void carregar()
  }, [carregar])

  /** Mescla a conta devolvida pelo back (sem segredo) na lista local. */
  const meslarConta = useCallback((atualizada: Partial<ContaRow> & { id: number }) => {
    setContas((atual) =>
      atual.map((c) => (c.id === atualizada.id ? { ...c, ...atualizada } : c)),
    )
  }, [])

  // ---- Nova conta (CRUD genérico: só label/canalTipo/scopes — credencial nunca aqui)

  const criarConta = useCallback(async () => {
    if (!bundle || !modalNova || ocupado !== null) return
    const label = modalNova.label.trim()
    if (label.length === 0) return
    setOcupado("nova")
    setFeedback(null)
    try {
      await bundle.http.request<unknown>(
        "POST",
        `${prefixo}/contas`,
        {
          body: {
            canalTipo: modalNova.canalTipo,
            label,
            ...(modalNova.scopes.trim().length > 0 ? { scopes: modalNova.scopes.trim() } : {}),
          },
          auth: "access",
        },
      )
      setModalNova(null)
      setFeedback({ tipo: "ok", titulo: `Conta "${label}" criada — conecte a credencial para usar.` })
      await carregar()
    } catch (erro) {
      setFeedback({ tipo: "erro", titulo: `Não foi possível criar a conta: ${textoDoErro(erro)}`, })
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregar, modalNova, ocupado, prefixo])

  // ---- Conectar (única via de entrada de segredo no front)

  const abrirConectar = useCallback((conta: ContaRow) => {
    setFeedback(null)
    setModalConectar({ contaId: conta.id, contaLabel: conta.label, credencial: "" })
  }, [])

  const confirmarConectar = useCallback(async () => {
    if (!bundle || !modalConectar || ocupado !== null) return
    const { contaId, contaLabel } = modalConectar
    // O valor vive em variável local da chamada; o state do modal é
    // destruído no fechamento (sucesso OU erro), nunca após a resposta.
    const credencial = modalConectar.credencial
    if (credencial.trim().length === 0) return
    setOcupado(`conectar-${String(contaId)}`)
    try {
      const resposta = await bundle.http.request<ResultadoConectar>(
        "POST",
        `/contas/${String(contaId)}/conectar`,
        { body: { credencial }, auth: "access" },
      )
      setModalConectar(null)
      const conta = resposta?.conta
      if (conta && typeof conta.id === "number") meslarConta(conta as Partial<ContaRow> & { id: number })
      setFeedback({
        tipo: "ok",
        titulo: `Conta "${contaLabel}" conectada — credencial cifrada no cofre (ponteiro, nunca aqui).`,
      })
    } catch (erro) {
      // Fecha e descarta o segredo também na falha: resposta chegou, acabou.
      setModalConectar(null)
      setFeedback({ tipo: "erro", titulo: `Conexão falhou: ${textoDoErro(erro)}` })
    } finally {
      setOcupado(null)
    }
  }, [bundle, meslarConta, modalConectar, ocupado])

  // ---- Testar conexão (POST teste-conexao → badge segue a resposta)

  const testarConexao = useCallback(
    async (conta: ContaRow) => {
      if (!bundle || ocupado !== null) return
      setOcupado(`testar-${String(conta.id)}`)
      setFeedback(null)
      try {
        const resposta = await bundle.http.request<ResultadoTeste>(
          "POST",
          `/contas/${String(conta.id)}/teste-conexao`,
          { auth: "access" },
        )
        meslarConta({
          id: conta.id,
          statusCredencial: resposta.status,
          verificadoEm: resposta.verificadoEm,
        })
        const rotulo = ROTULO_STATUS[resposta.status] ?? resposta.status
        setFeedback({
          tipo: resposta.status === "conectada" ? "ok" : "info",
          titulo: `Teste de conexão: ${rotulo}${resposta.motivo ? ` — ${resposta.motivo}` : ""}.`,
        })
      } catch (erro) {
        setFeedback({ tipo: "erro", titulo: `Teste de conexão falhou: ${textoDoErro(erro)}` })
      } finally {
        setOcupado(null)
      }
    },
    [bundle, meslarConta, ocupado],
  )

  // ---- Desconectar (remove ponteiro/status; cofre mantém a entrada órfã)

  const desconectarConta = useCallback(
    async (conta: ContaRow) => {
      if (!bundle || ocupado !== null) return
      setOcupado(`desconectar-${String(conta.id)}`)
      setFeedback(null)
      try {
        const resposta = await bundle.http.request<ResultadoConectar>(
          "POST",
          `/contas/${String(conta.id)}/desconectar`,
          { auth: "access" },
        )
        if (resposta?.conta && typeof resposta.conta.id === "number") {
          meslarConta(resposta.conta as Partial<ContaRow> & { id: number })
        } else {
          meslarConta({ id: conta.id, statusCredencial: "desconectada", credencialRef: null })
        }
        setFeedback({ tipo: "ok", titulo: `Conta "${conta.label}" desconectada — ponteiro removido.` })
      } catch (erro) {
        setFeedback({ tipo: "erro", titulo: `Desconexão falhou: ${textoDoErro(erro)}` })
      } finally {
        setOcupado(null)
      }
    },
    [bundle, meslarConta, ocupado],
  )

  // ---- Derivados -------------------------------------------------------------

  const podeCriar = useMemo(
    () => ehAdmin && modalNova !== null && modalNova.label.trim().length > 0 && ocupado === null,
    [ehAdmin, modalNova, ocupado],
  )
  const podeConectarDialog = useMemo(
    () => modalConectar !== null && modalConectar.credencial.trim().length > 0 && ocupado === null,
    [modalConectar, ocupado],
  )

  // ---- Render ----------------------------------------------------------------

  return (
    <Box
      data-testid="tela-contas"
      sx={{
        maxWidth: 680,
        mx: "auto",
        px: 1.5,
        pb: 6,
        width: "100%",
        boxSizing: "border-box",
        overflowX: "hidden",
      }}
    >
      <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1} sx={{ mb: 0.5 }}>
        <Typography variant="h6" sx={{ fontWeight: 700 }}>
          Contas
        </Typography>
        <Stack direction="row" spacing={1}>
          <Button
            size="small"
            startIcon={<RefreshRoundedIcon />}
            onClick={() => void carregar()}
            disabled={carregando || ocupado !== null}
            data-testid="botao-atualizar"
            sx={{ minHeight: 44, minWidth: 44 }}
          >
            Atualizar
          </Button>
          <Button
            size="small"
            variant="contained"
            startIcon={<AddCircleOutlineRoundedIcon />}
            onClick={() => {
              setFeedback(null)
              setModalNova({ canalTipo: "youtube", label: "", scopes: "" })
            }}
            disabled={!ehAdmin || carregando || ocupado !== null}
            data-testid="botao-nova-conta"
            sx={{ minHeight: 44 }}
          >
            Nova conta
          </Button>
        </Stack>
      </Stack>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 1.5 }}>
        Contas externas de publicação — várias por tipo. A credencial é cifrada no cofre no momento
        da conexão: ela nunca aparece nesta tela nem fica guardada depois da resposta.
      </Typography>

      {!ehAdmin ? (
        <Alert severity="info" sx={{ mb: 1.5 }} data-testid="aviso-somente-leitura">
          Somente admin conecta, testa ou desconecta credenciais. Você está em modo leitura.
        </Alert>
      ) : null}

      {erroCarga ? (
        <Alert severity="error" sx={{ mb: 1.5 }} data-testid="erro-carga">
          {erroCarga}
        </Alert>
      ) : null}

      {feedback ? (
        <Alert
          severity={feedback.tipo === "ok" ? "success" : feedback.tipo === "erro" ? "error" : "info"}
          onClose={() => setFeedback(null)}
          sx={{ mb: 1.5 }}
          data-testid="feedback-acao"
        >
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {feedback.titulo}
          </Typography>
        </Alert>
      ) : null}

      {carregando ? (
        <Box data-testid="carregando" sx={{ display: "grid", placeItems: "center", py: 6 }}>
          <CircularProgress size={28} />
        </Box>
      ) : contas.length === 0 ? (
        <Paper variant="outlined" data-testid="vazio-contas" sx={{ p: 3, textAlign: "center" }}>
          <Typography variant="body1" sx={{ fontWeight: 600 }}>
            Nenhuma conta cadastrada
          </Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            Crie a primeira conta em "Nova conta" e depois conecte a credencial (só o ponteiro vive
            na tabela; o segredo vai para o cofre).
          </Typography>
        </Paper>
      ) : (
        <Stack spacing={1.5}>
          {contas.map((conta) => (
            <CartaoConta
              key={String(conta.id)}
              conta={conta}
              ehAdmin={ehAdmin}
              ocupado={ocupado !== null}
              onConectar={abrirConectar}
              onTestar={(c) => void testarConexao(c)}
              onDesconectar={(c) => void desconectarConta(c)}
            />
          ))}
        </Stack>
      )}

      {/* Modal: Nova conta — SOMENTE label/canalTipo/scopes (CRUD genérico). */}
      <Dialog open={modalNova !== null} onClose={() => setModalNova(null)} maxWidth="sm" fullWidth>
        <DialogTitle>Nova conta</DialogTitle>
        <DialogContent>
          {modalNova && (
            <Stack spacing={2} sx={{ mt: 0.5 }}>
              <Box>
                <Typography variant="body2" fontWeight={700} sx={{ mb: 0.5 }}>
                  Tipo de canal
                </Typography>
                <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 0.75 }} data-testid="seletor-tipo">
                  {TIPOS_CONTA.map((tipo) => {
                    const ativo = modalNova.canalTipo === tipo.value
                    return (
                      <Chip
                        key={tipo.value}
                        label={tipo.label}
                        color={ativo ? "primary" : "default"}
                        variant={ativo ? "filled" : "outlined"}
                        onClick={() => setModalNova((n) => (n ? { ...n, canalTipo: tipo.value } : n))}
                        data-testid={`chip-tipo-${tipo.value}`}
                      />
                    )
                  })}
                </Stack>
              </Box>
              <TextField
                label="Rótulo"
                value={modalNova.label}
                onChange={(e) => setModalNova((n) => (n ? { ...n, label: e.target.value } : n))}
                size="small"
                fullWidth
                placeholder="Rótulo da conta"
                slotProps={{ htmlInput: { "data-testid": "input-nova-label" } }}
              />
              <TextField
                label="Scopes"
                value={modalNova.scopes}
                onChange={(e) => setModalNova((n) => (n ? { ...n, scopes: e.target.value } : n))}
                size="small"
                fullWidth
                placeholder="Escopos (opcional)"
                helperText="Opcional — escopos OAuth aprovados"
                slotProps={{ htmlInput: { "data-testid": "input-nova-scopes" } }}
              />
              <Typography variant="caption" color="text.secondary">
                A credencial NÃO entra por aqui: ela é informada só no fluxo "Conectar" e vai direto
                para o cofre.
              </Typography>
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalNova(null)} data-testid="botao-cancelar-nova">
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void criarConta()}
            disabled={!podeCriar}
            data-testid="botao-confirmar-nova"
          >
            {ocupado === "nova" ? "Criando…" : "Criar"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Modal: Conectar — campo ÚNICO de credencial, enviado só no POST. */}
      <Dialog
        open={modalConectar !== null}
        onClose={() => setModalConectar(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>Conectar credencial</DialogTitle>
        <DialogContent>
          {modalConectar && (
            <Stack spacing={1.5} sx={{ mt: 0.5 }}>
              <Typography variant="body2" color="text.secondary" data-testid="conectar-alvo">
                Conta: {modalConectar.contaLabel}
              </Typography>
              <TextField
                label="Credencial"
                type="password"
                value={modalConectar.credencial}
                onChange={(e) =>
                  setModalConectar((m) => (m ? { ...m, credencial: e.target.value } : m))
                }
                size="small"
                fullWidth
                autoComplete="off"
                placeholder="Cole a credencial uma única vez"
                helperText="Enviada uma única vez, cifrada no cofre. Nada fica na tela depois da resposta."
                slotProps={{ htmlInput: { "data-testid": "input-credencial" } }}
              />
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalConectar(null)} data-testid="botao-cancelar-conectar">
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void confirmarConectar()}
            disabled={!podeConectarDialog}
            data-testid="botao-confirmar-conectar"
          >
            {ocupado !== null && ocupado.startsWith("conectar-") ? "Conectando…" : "Conectar"}
          </Button>
        </DialogActions>
      </Dialog>

      <Divider sx={{ my: 2 }} />
      <Typography variant="caption" color="text.secondary" data-testid="rodape-regras">
        Segredo só via cofre (ponteiro) · expiração atualiza statusCredencial+verificadoEm · OAuth
        real e publicação automática são da fase seguinte (t13).
      </Typography>
    </Box>
  )
}

export default ContasScreen
