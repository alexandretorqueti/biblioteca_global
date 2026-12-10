/**
 * AgentesScreen — Configurações › Agentes (macro #11, subtarefa 4).
 *
 * CRUD de `agentes_config` (nome, agenteId único, modeloDefaultId, ativo) com
 * as validações de ESPEC-CRUD. Tela custom (padrão Provedores/Contas, mesmo
 * macro) porque a grade genérica:
 *
 * 1. não restringe o seletor `multipleChoice` de `modeloDefaultId` aos
 *    provedores/modelos ATIVOS (o runtime carrega o resource inteiro —
 *    `runtime.getLoadOptions` não filtra); aqui a lista de opções vem de
 *    `provedores_modelos` filtrada por `ativo`, e modelos inativos nunca são
 *    selecionáveis — ao editar um agente cujo default ficou inativo, o valor
 *    atual continua visível como opção DESABILITADA (honestidade: não
 *    apagamos o default em silêncio);
 * 2. não traduz o 409 de unicidade (`agentes_config_agente_id_unico`,
 *    validado no backend via ER_DUP_ENTRY → "Registro duplicado") em mensagem
 *    clara apontando o campo `agenteId`.
 *
 * A declaração cadastro de referência (`agentes_config_cadastro` em
 * config.ts/config.json) permanece como fonte de verdade dos campos/máscaras
 * do CRUD genérico (precedente Provedores/Kanban). A tela grava exatamente as
 * mesmas colunas camelCase do CRUD genérico (espelho schema.ts/agentes_config:
 * nome, agenteId, modeloDefaultId, ativo).
 *
 * Ligação com o orquestrador (criterio de regressão): a precedência de modelos
 * do pipeline de geração é `briefs.modeloOverrides` >
 * `agentes_config.modelo_default_id` > 1ª linha ativa do catálogo
 * (apps/api/src/modules/orquestrador/geracao.service.ts); mudar o "Modelo
 * padrão" nesta tela altera a coluna lida pelo orquestrador para novos briefs
 * sem overrides — coberto por geracao-e2e.spec.ts (API) e pelo body do PUT
 * aqui (web).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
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
  FormControlLabel,
  InputLabel,
  MenuItem,
  Paper,
  Select,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from "@mui/material"
import AddCircleOutlineRoundedIcon from "@mui/icons-material/AddCircleOutlineRounded"
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded"
import type { CustomScreenComponent } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-agentes"

const SLUG = "marketingglobal"

const PAGINA_TAM = 100
const PAGINAS_MAX = 10

/** Limite da coluna `agentes_config.agente_id` (schema.ts varchar(120)). */
const AGENTE_ID_MAX = 120

/** Perfis com escrita no CRUD genérico (mesma lista do back). */
const PERFIS_ESCRITA = ["admin", "gerente", "operador"]

// ---------------------------------------------------------------------------
// Tipos (linhas camelCase do CRUD genérico — espelho schema.ts/agentes_config)
// ---------------------------------------------------------------------------

interface AgenteRow {
  id: number
  nome: string
  agenteId: string
  /** FK → provedores_modelos.id (nullable). */
  modeloDefaultId: number | null
  ativo: boolean | null
}

interface ModeloRow {
  id: number
  nome: string
  tipo: string | null
  ativo: boolean | null
}

interface Paginacao<T> {
  items?: T[]
  total?: number
}

// ---------------------------------------------------------------------------
// Utilidades de exibição/validação
// ---------------------------------------------------------------------------

/** Normaliza booleano vindo do CRUD (true/false; tolera 1/"1" por robustez). */
function ehAtivo(valor: unknown): boolean {
  return valor === true || valor === 1 || valor === "1"
}

/**
 * Mensagem legível de erro vinda do ApiClientError. `details` pode vir como
 * `{ motivo }` (extensões de escopo) ou como lista de issues do Zod
 * (`{ caminho, problema }` do BadRequestException do CRUD genérico).
 */
function textoDoErro(erro: unknown): string {
  if (erro && typeof erro === "object") {
    const bruto = erro as { message?: unknown; details?: unknown; status?: unknown }
    const d = bruto.details
    if (d && typeof d === "object" && !Array.isArray(d)) {
      const motivo = (d as { motivo?: unknown }).motivo
      if (typeof motivo === "string" && motivo.trim().length > 0) return motivo.trim()
    }
    if (Array.isArray(d) && d.length > 0) {
      const questoes = d
        .map((item) => {
          if (item && typeof item === "object") {
            const q = item as { caminho?: unknown; problema?: unknown }
            if (typeof q.caminho === "string" && typeof q.problema === "string") {
              return `${q.caminho}: ${q.problema}`
            }
          }
          return null
        })
        .filter((s): s is string => s !== null)
      if (questoes.length > 0) return questoes.join(" · ")
    }
    if (typeof bruto.message === "string" && bruto.message.trim().length > 0) {
      return bruto.message.trim()
    }
    const status = bruto.status
    if (typeof status === "number") return `A API respondeu ${String(status)}.`
  }
  return "Erro inesperado ao falar com a API."
}

/** 409 no CRUD de agentes_config só pode vir da unicidade de agente_id. */
function erroDeUnicidade(erro: unknown): boolean {
  const status = (erro as { status?: unknown })?.status
  return status === 409
}

interface Feedback {
  tipo: "ok" | "erro" | "info"
  titulo: string
}

interface ModalFormState {
  modo: "novo" | "editar"
  linhaId?: number
  nome: string
  agenteId: string
  /** "" = nenhum; senão o id (string) do provedor/modelo default. */
  modeloDefaultId: string
  ativo: boolean
  /**
   * Nome do modelo default atual quando ele NÃO está entre os ativos
   * (inativado/excluído desde a última edição) — exibido como opção
   * desabilitada para o usuário não perder o valor por acidente.
   */
  modeloInativoAtual?: string
}

interface ModalExcluirState {
  linhaId: number
  linhaNome: string
}

// ---------------------------------------------------------------------------
// Linha da grade
// ---------------------------------------------------------------------------

function celulaEstilo(): object {
  return { borderBottom: 1, borderColor: "divider", py: 0.75 }
}

interface LinhaAgenteProps {
  linha: AgenteRow
  /** Rótulo do modelo default (resolvido no catálogo); null sem default. */
  rotuloModelo: string | null
  /** Default aponta para modelo inativo (ou sumido) — sinaliza na coluna. */
  modeloInativo: boolean
  podeEscrever: boolean
  ocupado: boolean
  onEditar: (linha: AgenteRow) => void
  onAlternar: (linha: AgenteRow) => void
  onExcluir: (linha: AgenteRow) => void
}

function LinhaAgente({
  linha,
  rotuloModelo,
  modeloInativo,
  podeEscrever,
  ocupado,
  onEditar,
  onAlternar,
  onExcluir,
}: LinhaAgenteProps) {
  const ativo = ehAtivo(linha.ativo)
  return (
    <TableRow data-testid={`linha-agente-${String(linha.id)}`}>
      <TableCell sx={celulaEstilo()}>
        <Typography variant="body2" sx={{ fontWeight: 700, wordBreak: "break-word" }} data-testid={`nome-agente-${String(linha.id)}`}>
          {linha.nome}
        </Typography>
      </TableCell>
      <TableCell sx={celulaEstilo()}>
        <Typography variant="caption" color="text.secondary" data-testid={`agenteid-agente-${String(linha.id)}`} sx={{ wordBreak: "break-all" }}>
          {linha.agenteId}
        </Typography>
      </TableCell>
      <TableCell sx={{ ...celulaEstilo(), maxWidth: 280 }}>
        <Typography variant="body2" data-testid={`modelo-agente-${String(linha.id)}`}>
          {rotuloModelo ?? "—"}
          {linha.modeloDefaultId !== null && modeloInativo ? (
            <Typography component="span" variant="caption" color="warning.main" data-testid={`modelo-inativo-${String(linha.id)}`}>
              {" (inativo)"}
            </Typography>
          ) : null}
        </Typography>
      </TableCell>
      <TableCell sx={celulaEstilo()}>
        <Chip
          size="small"
          label={ativo ? "Ativo" : "Inativo"}
          color={ativo ? "success" : "default"}
          data-testid={`ativo-agente-${String(linha.id)}`}
          sx={{ height: 22 }}
        />
      </TableCell>
      <TableCell sx={celulaEstilo()} align="right">
        <Stack direction="row" spacing={0.75} justifyContent="flex-end" flexWrap="wrap" useFlexGap>
          <Button
            size="small"
            variant="outlined"
            disabled={!podeEscrever || ocupado}
            onClick={() => onEditar(linha)}
            data-testid={`botao-editar-${String(linha.id)}`}
            sx={{ minHeight: 36 }}
          >
            Editar
          </Button>
          <Button
            size="small"
            variant="outlined"
            color={ativo ? "warning" : "success"}
            disabled={!podeEscrever || ocupado}
            onClick={() => onAlternar(linha)}
            data-testid={`botao-alternar-${String(linha.id)}`}
            sx={{ minHeight: 36 }}
          >
            {ativo ? "Desativar" : "Ativar"}
          </Button>
          <Button
            size="small"
            color="error"
            variant="outlined"
            disabled={!podeEscrever || ocupado}
            onClick={() => onExcluir(linha)}
            data-testid={`botao-excluir-${String(linha.id)}`}
            sx={{ minHeight: 36 }}
          >
            Excluir
          </Button>
        </Stack>
      </TableCell>
    </TableRow>
  )
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

const AgentesScreen: CustomScreenComponent = function AgentesScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`
  const podeEscrever = PERFIS_ESCRITA.includes(auth?.projeto?.perfil ?? "")

  const [linhas, setLinhas] = useState<AgenteRow[]>([])
  const [modelos, setModelos] = useState<ModeloRow[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  /** `novo` | `editar-<id>` | `alternar-<id>` | `excluir-<id>` | null. */
  const [ocupado, setOcupado] = useState<string | null>(null)
  const [modalForm, setModalForm] = useState<ModalFormState | null>(null)
  const [modalExcluir, setModalExcluir] = useState<ModalExcluirState | null>(null)
  const [erroForm, setErroForm] = useState<string | null>(null)

  const geracaoCargaRef = useRef(0)

  /** Catálogo ATIVO — único conjunto selecionável como "Modelo padrão". */
  const modelosAtivos = useMemo(() => modelos.filter((m) => ehAtivo(m.ativo)), [modelos])
  const modelosPorId = useMemo(() => {
    const mapa = new Map<number, ModeloRow>()
    for (const m of modelos) mapa.set(Number(m.id), m)
    return mapa
  }, [modelos])

  // ---- Carga ---------------------------------------------------------------

  const carregar = useCallback(async () => {
    if (!bundle) {
      setCarregando(false)
      setErroCarga("Sessão indisponível — faça login para gerenciar agentes.")
      return
    }
    const geracao = ++geracaoCargaRef.current
    setCarregando(true)
    setErroCarga(null)
    try {
      const agentes: AgenteRow[] = []
      const catalogos: ModeloRow[] = []
      // Agentes e catálogo em páginas de até 100 (limite do CRUD genérico).
      for (let pagina = 1; pagina <= PAGINAS_MAX; pagina++) {
        const resposta = await bundle.http.request<Paginacao<AgenteRow>>(
          "GET",
          `${prefixo}/agentes_config`,
          { query: { page: pagina, pageSize: PAGINA_TAM }, auth: "access" },
        )
        const lote = resposta?.items ?? []
        agentes.push(...lote)
        const total = typeof resposta?.total === "number" ? resposta.total : agentes.length
        if (lote.length === 0 || agentes.length >= total) break
      }
      for (let pagina = 1; pagina <= PAGINAS_MAX; pagina++) {
        // Catálogo completo (não só ativos): a grade precisa ROTULAR o default
        // inativo com honestidade; o seletor filtra ativos em `modelosAtivos`.
        const resposta = await bundle.http.request<Paginacao<ModeloRow>>(
          "GET",
          `${prefixo}/provedores_modelos`,
          { query: { page: pagina, pageSize: PAGINA_TAM }, auth: "access" },
        )
        const lote = resposta?.items ?? []
        catalogos.push(...lote)
        const total = typeof resposta?.total === "number" ? resposta.total : catalogos.length
        if (lote.length === 0 || catalogos.length >= total) break
      }
      if (geracao !== geracaoCargaRef.current) return
      // Mais recentes primeiro (mesma ordem da grade genérica por id desc).
      agentes.sort((a, b) => Number(b.id) - Number(a.id))
      setLinhas(agentes)
      setModelos(catalogos)
    } catch (erro) {
      if (geracao !== geracaoCargaRef.current) return
      setErroCarga(textoDoErro(erro))
    } finally {
      if (geracao === geracaoCargaRef.current) setCarregando(false)
    }
  }, [bundle, prefixo])

  useEffect(() => {
    void carregar()
  }, [carregar])

  // ---- Criar / editar ------------------------------------------------------

  const abrirNovo = useCallback(() => {
    setErroForm(null)
    setFeedback(null)
    setModalForm({ modo: "novo", nome: "", agenteId: "", modeloDefaultId: "", ativo: true })
  }, [])

  const abrirEditar = useCallback(
    (linha: AgenteRow) => {
      setErroForm(null)
      setFeedback(null)
      const modeloId = linha.modeloDefaultId === null ? null : Number(linha.modeloDefaultId)
      const modelo = modeloId === null ? undefined : modelosPorId.get(modeloId)
      const inativoAtual =
        modelo !== undefined && !ehAtivo(modelo.ativo)
          ? `${modelo.nome} (inativo)`
          : modelo === undefined && modeloId !== null
            ? `modelo #${String(modeloId)} (indisponível)`
            : undefined
      setModalForm({
        modo: "editar",
        linhaId: linha.id,
        nome: linha.nome ?? "",
        agenteId: linha.agenteId ?? "",
        modeloDefaultId: modeloId === null ? "" : String(modeloId),
        ativo: ehAtivo(linha.ativo),
        modeloInativoAtual: inativoAtual,
      })
    },
    [modelosPorId],
  )

  const submitForm = useCallback(async () => {
    if (!bundle || !modalForm || ocupado !== null) return
    const nome = modalForm.nome.trim()
    const agenteId = modalForm.agenteId.trim()
    const modeloVazio = modalForm.modeloDefaultId === ""
    const modeloNum = modeloVazio ? null : Number(modalForm.modeloDefaultId)
    const modeloSelecionadoAtivo =
      modeloNum !== null && modelosAtivos.some((m) => Number(m.id) === modeloNum)
    // Editar sem tocar num default que ficou inativo preserva o valor atual
    // (opção desabilitada do modal); trocar por inativo/estranho é bloqueado.
    const preservaInativoAtual =
      !modeloSelecionadoAtivo &&
      modalForm.modo === "editar" &&
      modeloNum !== null &&
      modalForm.modeloInativoAtual !== undefined &&
      modelosPorId.get(modeloNum) !== undefined

    if (nome.length === 0) {
      setErroForm("Nome é obrigatório.")
      return
    }
    if (agenteId.length === 0) {
      setErroForm("ID do agente é obrigatório.")
      return
    }
    if (agenteId.length > AGENTE_ID_MAX) {
      setErroForm(`ID do agente deve ter no máximo ${String(AGENTE_ID_MAX)} caracteres.`)
      return
    }
    if (!modeloVazio && !modeloSelecionadoAtivo && !preservaInativoAtual) {
      setErroForm("Modelo padrão deve ser um provedor/modelo ativo cadastrado.")
      return
    }

    const corpo: Record<string, unknown> = { nome, agenteId, ativo: modalForm.ativo }
    if (preservaInativoAtual && modeloNum !== null) corpo.modeloDefaultId = modeloNum
    else if (!modeloVazio && modeloNum !== null) corpo.modeloDefaultId = modeloNum
    else if (modalForm.modo === "editar") corpo.modeloDefaultId = null
    // Em "novo", sem seleção a coluna simply não entra (nullable no schema).

    const alvos = {
      novo: `${prefixo}/agentes_config`,
      editar: `${prefixo}/agentes_config/${String(modalForm.linhaId)}`,
    }
    const alvo = modalForm.modo === "novo" ? alvos.novo : alvos.editar

    setOcupado(modalForm.modo === "novo" ? "novo" : `editar-${String(modalForm.linhaId)}`)
    setErroForm(null)
    try {
      await bundle.http.request<unknown>(
        modalForm.modo === "novo" ? "POST" : "PUT",
        alvo,
        { body: corpo, auth: "access" },
      )
      setFeedback({
        tipo: "ok",
        titulo:
          modalForm.modo === "novo"
            ? `Agente "${agenteId}" cadastrado.`
            : `Agente "${agenteId}" atualizado — novos briefs sem override passam a usar este default.`,
      })
      setModalForm(null)
      await carregar()
    } catch (erro) {
      setErroForm(
        erroDeUnicidade(erro)
          ? `Não foi possível salvar: já existe um agente com o ID do agente "${agenteId}" — o identificador precisa ser único. Escolha outro (ex.: acrescente um sufixo).`
          : `Não foi possível salvar: ${textoDoErro(erro)}`,
      )
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregar, modelosAtivos, modelosPorId, modalForm, ocupado, prefixo])

  // ---- Ativar/desativar (row-action, PUT parcial) ---------------------------

  const alternarAtivo = useCallback(
    async (linha: AgenteRow) => {
      if (!bundle || ocupado !== null) return
      const novoValor = !ehAtivo(linha.ativo)
      setOcupado(`alternar-${String(linha.id)}`)
      try {
        await bundle.http.request<unknown>(
          "PUT",
          `${prefixo}/agentes_config/${String(linha.id)}`,
          { body: { ativo: novoValor }, auth: "access" },
        )
        setFeedback({
          tipo: "ok",
          titulo: `Agente "${linha.agenteId}" ${novoValor ? "ativado" : "desativado"}.`,
        })
        await carregar()
      } catch (erro) {
        setFeedback({
          tipo: "erro",
          titulo: erroDeUnicidade(erro)
            ? `Não foi possível alterar o status: conflito de unicidade no ID do agente ("${linha.agenteId}").`
            : `Não foi possível alterar o status: ${textoDoErro(erro)}`,
        })
      } finally {
        setOcupado(null)
      }
    },
    [bundle, carregar, ocupado, prefixo],
  )

  // ---- Excluir (CRUD genérico, com confirmação) -----------------------------

  const abrirExcluir = useCallback((linha: AgenteRow) => {
    setFeedback(null)
    setModalExcluir({ linhaId: linha.id, linhaNome: linha.nome })
  }, [])

  const confirmarExcluir = useCallback(async () => {
    if (!bundle || !modalExcluir || ocupado !== null) return
    const { linhaId, linhaNome } = modalExcluir
    setOcupado(`excluir-${String(linhaId)}`)
    try {
      await bundle.http.request<unknown>(
        "DELETE",
        `${prefixo}/agentes_config/${String(linhaId)}`,
        { auth: "access" },
      )
      setModalExcluir(null)
      setFeedback({ tipo: "ok", titulo: `Agente "${linhaNome}" removido.` })
      await carregar()
    } catch (erro) {
      setModalExcluir(null)
      setFeedback({ tipo: "erro", titulo: `Não foi possível excluir: ${textoDoErro(erro)}` })
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregar, modalExcluir, ocupado, prefixo])

  const podeSalvarForm = useMemo(
    () => modalForm !== null && ocupado === null,
    [modalForm, ocupado],
  )

  // ---- Render ----------------------------------------------------------------

  return (
    <Box sx={{ p: 0.5 }}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1} sx={{ mb: 1, flexWrap: "wrap", gap: 1 }}>
        <Typography variant="h6" sx={{ fontWeight: 800 }}>
          Agentes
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
            onClick={abrirNovo}
            disabled={!podeEscrever || carregando || ocupado !== null}
            data-testid="botao-novo-agente"
            sx={{ minHeight: 44 }}
          >
            Novo agente
          </Button>
        </Stack>
      </Stack>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 1.5 }}>
        Agentes executores e seus modelos padrão. O seletor "Modelo padrão" lista apenas
        provedores/modelos ativos; o default do agente é aplicado pelo orquestrador a novos briefs
        sem override de modelo.
      </Typography>

      {!podeEscrever ? (
        <Alert severity="info" sx={{ mb: 1.5 }} data-testid="aviso-somente-leitura">
          Seu perfil consulta o catálogo; criar, editar, ativar/desativar e excluir exigem
          admin/gerente/operador.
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
      ) : linhas.length === 0 ? (
        <Paper variant="outlined" data-testid="vazio-agentes" sx={{ p: 3, textAlign: "center" }}>
          <Typography variant="body1" sx={{ fontWeight: 600 }}>
            Nenhum agente cadastrado
          </Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            Cadastre em "Novo agente" — o ID do agente é o identificador externo único (ex.: slug
            no motor) e o modelo padrão vale para novos briefs sem override.
          </Typography>
        </Paper>
      ) : (
        <TableContainer component={Paper} variant="outlined" data-testid="grade-agentes">
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={celulaEstilo()}>Nome</TableCell>
                <TableCell sx={celulaEstilo()}>ID externo</TableCell>
                <TableCell sx={celulaEstilo()}>Modelo padrão</TableCell>
                <TableCell sx={celulaEstilo()}>Ativo</TableCell>
                <TableCell sx={celulaEstilo()} align="right">Ações</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {linhas.map((linha) => {
                const modeloId = linha.modeloDefaultId === null ? null : Number(linha.modeloDefaultId)
                const modelo = modeloId === null ? undefined : modelosPorId.get(modeloId)
                const rotulo =
                  modeloId === null
                    ? null
                    : modelo !== undefined
                      ? modelo.nome
                      : `#${String(modeloId)}`
                return (
                  <LinhaAgente
                    key={String(linha.id)}
                    linha={linha}
                    rotuloModelo={rotulo}
                    modeloInativo={modeloId !== null && (modelo === undefined || !ehAtivo(modelo.ativo))}
                    podeEscrever={podeEscrever}
                    ocupado={ocupado !== null}
                    onEditar={abrirEditar}
                    onAlternar={alternarAtivo}
                    onExcluir={abrirExcluir}
                  />
                )
              })}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      {/* Modal: criar/editar — opções de modelo restritas aos ativos. */}
      <Dialog open={modalForm !== null} onClose={() => setModalForm(null)} maxWidth="sm" fullWidth>
        <DialogTitle>{modalForm?.modo === "editar" ? "Editar agente" : "Novo agente"}</DialogTitle>
        <DialogContent>
          {modalForm && (
            <Stack spacing={2} sx={{ mt: 0.5 }}>
              {erroForm ? (
                <Alert severity="error" data-testid="erro-form">
                  {erroForm}
                </Alert>
              ) : null}
              <TextField
                label="Nome"
                value={modalForm.nome}
                onChange={(e) => setModalForm((f) => (f ? { ...f, nome: e.target.value } : f))}
                size="small"
                fullWidth
                required
                placeholder="Nome de exibição do agente"
                slotProps={{ htmlInput: { "data-testid": "input-nome" } }}
              />
              <TextField
                label="ID do agente"
                value={modalForm.agenteId}
                onChange={(e) => setModalForm((f) => (f ? { ...f, agenteId: e.target.value } : f))}
                size="small"
                fullWidth
                required
                placeholder="Identificador externo único (ex.: slug no motor)"
                helperText="Identificador externo único (ex.: slug no motor)"
                slotProps={{ htmlInput: { "data-testid": "input-agente-id", maxLength: AGENTE_ID_MAX } }}
              />
              <Box>
                <InputLabel id="label-modelo-default" sx={{ top: -8 }}>
                  Modelo padrão
                </InputLabel>
                <Select
                  labelId="label-modelo-default"
                  label="Modelo padrão"
                  value={modalForm.modeloDefaultId}
                  onChange={(e) =>
                    setModalForm((f) => (f ? { ...f, modeloDefaultId: String(e.target.value) } : f))
                  }
                  size="small"
                  fullWidth
                  displayEmpty
                  data-testid="select-modelo-default"
                >
                  <MenuItem value="" data-testid="opcao-modelo-nenhum">
                    — nenhum —
                  </MenuItem>
                  {modelosAtivos.map((modelo) => (
                    <MenuItem key={String(modelo.id)} value={String(modelo.id)} data-testid={`opcao-modelo-${String(modelo.id)}`}>
                      {modelo.nome}
                      {modelo.tipo ? (
                        <Typography component="span" variant="caption" color="text.secondary" sx={{ ml: 0.75 }}>
                          {` (${modelo.tipo})`}
                        </Typography>
                      ) : null}
                    </MenuItem>
                  ))}
                  {modalForm.modeloInativoAtual !== undefined && modalForm.modeloDefaultId !== "" ? (
                    <MenuItem value={modalForm.modeloDefaultId} disabled data-testid="opcao-modelo-inativo-atual">
                      {modalForm.modeloInativoAtual}
                    </MenuItem>
                  ) : null}
                </Select>
                <Typography variant="caption" color="text.secondary" data-testid="aviso-modelo-so-ativos">
                  Apenas provedores/modelos ativos podem ser selecionados — o default do agente vale
                  para novos briefs sem override (o histórico não muda).
                </Typography>
              </Box>
              <FormControlLabel
                control={
                  <Switch
                    checked={modalForm.ativo}
                    onChange={(e) => setModalForm((f) => (f ? { ...f, ativo: e.target.checked } : f))}
                    data-testid="switch-ativo"
                  />
                }
                label="Ativo"
              />
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalForm(null)} data-testid="botao-cancelar-form">
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void submitForm()}
            disabled={!podeSalvarForm}
            data-testid="botao-confirmar-form"
          >
            {ocupado === "novo"
              ? "Criando…"
              : ocupado !== null && ocupado.startsWith("editar-")
                ? "Salvando…"
                : modalForm?.modo === "editar"
                  ? "Salvar"
                  : "Criar"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Confirm: excluir (CRUD genérico). */}
      <Dialog open={modalExcluir !== null} onClose={() => setModalExcluir(null)} maxWidth="xs" fullWidth>
        <DialogTitle>Excluir agente</DialogTitle>
        <DialogContent>
          {modalExcluir && (
            <Typography variant="body2" data-testid="excluir-alvo">
              {`Remover "${modalExcluir.linhaNome}" do catálogo? Briefs e jobs que usam este agente podem bloquear a exclusão (integridade referencial).`}
            </Typography>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalExcluir(null)} data-testid="botao-cancelar-excluir">
            Cancelar
          </Button>
          <Button
            variant="contained"
            color="error"
            onClick={() => void confirmarExcluir()}
            disabled={ocupado !== null}
            data-testid="botao-confirmar-excluir"
          >
            {ocupado !== null && ocupado.startsWith("excluir-") ? "Excluindo…" : "Excluir"}
          </Button>
        </DialogActions>
      </Dialog>

      <Divider sx={{ my: 2 }} />
      <Typography variant="caption" color="text.secondary" data-testid="rodape-regras">
        Nome e ID do agente obrigatórios · ID do agente único (validado no backend — duplicidade
        retorna erro claro aqui) · Modelo padrão somente entre ativos · briefs sem override usam o
        default do agente
      </Typography>
    </Box>
  )
}

export default AgentesScreen
