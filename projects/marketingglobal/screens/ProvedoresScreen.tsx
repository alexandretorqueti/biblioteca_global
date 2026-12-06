/**
 * ProvedoresScreen — Configurações › Provedores & Modelos (macro #11, subtarefa 3).
 *
 * Tela custom (padrão ContasScreen) porque a grade genérica da Biblioteca Global
 * NÃO cobre o fluxo de segredo: `rowActions` aceita apenas chamada HTTP sem body
 * (com `confirm`), sem campo de entrada, e o status da chave vive no endpoint de
 * METADADOS do cofre (`GET /cofre/provedores/:id/chave`, subtarefa 1) — não na
 * linha do resource. A lacuna foi registrada no relatório da subtarefa
 * (`lacunas_biblioteca` — rowAction com input write-only + coluna remota), não
 * contornada em silêncio; os componentes de campo da biblioteca (FieldMoney)
 * são usados onde existem.
 *
 * Regras honradas aqui:
 * - `chaveRef` (insertable/editable false na config) nunca entra no formulário
 *   de criação/edição, nunca é renderizado e nunca viaja em body de CRUD —
 *   ponteiro de segredo não é dado de exibição (REQ-D-004/REQ-D-010);
 * - o VALOR da chave só flui pelo cofre: `POST /cofre/segredos` (criar/
 *   substituir, versao+1) e `PATCH /cofre/segredos/rotacao` (re-cifragem), em
 *   campo write-only (`type="password"`, nunca repopulado por leitura, nunca
 *   re-buscado, descartado do estado após a resposta — sucesso OU erro);
 * - a grade exibe SOMENTE metadados da chave (definida — vN · data, ou
 *   "não definida") via endpoint de metadados da subtarefa 1;
 * - formulário valida required `nome`, enum `tipo` (llm/image/video/tts) e
 *   money BRL (`FieldMoney` coleta REAIS; a coluna `custo_unitario_centavos`
 *   guarda CENTAVOS inteiros — conversão única no submit);
 * - `ativo` como switch; CRUD (listar/criar/editar/excluir) pelo genérico do
 *   escopo (`/${slug}/provedores_modelos`), com refresh pós-gravacao.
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
  Paper,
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
import { FieldMoney, type CustomScreenComponent } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-provedores"

const SLUG = "marketingglobal"

const PAGINA_TAM = 100
const PAGINAS_MAX = 10

/** Perfis com escrita no CRUD genérico (mesma lista do back). */
const PERFIS_ESCRITA = ["admin", "gerente", "operador"]

// ---------------------------------------------------------------------------
// Tipos (linhas camelCase do CRUD genérico — espelho de schema.ts/provedores_modelos)
// ---------------------------------------------------------------------------

interface ProvedorRow {
  id: number
  nome: string
  tipo: string | null
  endpoint: string | null
  ativo: boolean | null
  /** Centavos de BRL (inteiro) — exibido com máscara money R$. */
  custoUnitarioCentavos: number | null
  unidadeCusto: string | null
  /** PONTEIRO do cofre — jamais renderizado; a tela usa só o metadado remoto. */
  chaveRef: string | null
}

interface Paginacao<T> {
  items?: T[]
  total?: number
}

/** Resposta fina de `GET /cofre/provedores/:id/chave` (subtarefa 1) — nunca valor. */
interface StatusChaveCofre {
  existe: boolean
  versao?: number
  atualizadoEm?: string | number | Date | null
}

/** Resposta de POST/PATCH do cofre — metadados apenas. */
interface MetadadoSegredo {
  chave: string
  algoritmo: string
  versao: number
  criadoEm?: string | number | Date
  atualizadoEm?: string | number | Date
}

// ---------------------------------------------------------------------------
// Vocabulário de exibição (nunca valores de segredo)
// ---------------------------------------------------------------------------

const TIPOS_PROVEDOR: Array<{ value: string; label: string }> = [
  { value: "llm", label: "LLM" },
  { value: "image", label: "Imagem" },
  { value: "video", label: "Vídeo" },
  { value: "tts", label: "TTS" },
]

function rotuloTipo(tipo: string | null): string {
  if (!tipo) return "—"
  return TIPOS_PROVEDOR.find((t) => t.value === tipo)?.label ?? tipo
}

const FORMATO_MOEDA = new Intl.NumberFormat("pt-BR", {
  style: "currency",
  currency: "BRL",
})

/** Centavos → "R$ X,XX" (convenção `*_centavos` do schema; ausente é "—"). */
function moedaBRL(centavos: number | null | undefined): string {
  if (typeof centavos !== "number" || !Number.isFinite(centavos)) return "—"
  return FORMATO_MOEDA.format(centavos / 100)
}

/** Data legível em pt-BR; ausente/inválido é "—" (honesto). */
function dataTexto(valor: string | number | Date | null | undefined): string {
  if (valor === null || valor === undefined || valor === "") return "—"
  const d = valor instanceof Date ? valor : new Date(valor)
  if (Number.isNaN(d.getTime())) return "—"
  return d.toLocaleString("pt-BR")
}

/** Convenção canônica do cofre para a chave do provedor (subtarefa 1/st1). */
function chaveCanonica(provedorId: number): string {
  return `provedor/${String(provedorId)}/chave`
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
      if (status === 403) return "Somente admin gerencia a chave no cofre (403)."
      return `A API respondeu ${String(status)}.`
    }
  }
  return "Erro inesperado ao falar com a API."
}

interface Feedback {
  tipo: "ok" | "erro" | "info"
  titulo: string
}

interface ModalFormState {
  modo: "novo" | "editar"
  linhaId?: number
  nome: string
  tipo: string
  endpoint: string
  /** Reais coletados pelo FieldMoney ("" = ausente); convertido a centavos no submit. */
  custoReais: string | number
  unidadeCusto: string
  ativo: boolean
}

/**
 * Modal da chave: o VALOR mora AQUI enquanto o usuário digita e é destruído
 * quando o modal fecha (sucesso OU erro) — nada de segredo sobrevivendo em
 * estado, DOM ou storage após a resposta. Nunca preenchido por leitura.
 */
interface ModalChaveState {
  provedorId: number
  provedorNome: string
  substituir: boolean
  valor: string
}

// ---------------------------------------------------------------------------
// Linha da grade
// ---------------------------------------------------------------------------

interface LinhaProvedorProps {
  linha: ProvedorRow
  /** `undefined` = consultando; `"erro"` = indisponível; senão o metadado. */
  status: StatusChaveCofre | "erro" | undefined
  podeEscrever: boolean
  ehAdmin: boolean
  ocupado: boolean
  onChave: (linha: ProvedorRow) => void
  onRotacionar: (linha: ProvedorRow) => void
  onEditar: (linha: ProvedorRow) => void
  onExcluir: (linha: ProvedorRow) => void
}

function celulaEstilo(): object {
  return { borderBottom: 1, borderColor: "divider", py: 0.75 }
}

function LinhaProvedor({
  linha,
  status,
  podeEscrever,
  ehAdmin,
  ocupado,
  onChave,
  onRotacionar,
  onEditar,
  onExcluir,
}: LinhaProvedorProps) {
  const chaveDefinida = status !== undefined && status !== "erro" && status.existe
  return (
    <TableRow data-testid={`linha-provedor-${String(linha.id)}`}>
      <TableCell sx={celulaEstilo()}>
        <Typography variant="body2" sx={{ fontWeight: 700, wordBreak: "break-word" }} data-testid={`nome-provedor-${String(linha.id)}`}>
          {linha.nome}
        </Typography>
      </TableCell>
      <TableCell sx={celulaEstilo()}>
        <Chip size="small" variant="outlined" label={rotuloTipo(linha.tipo)} data-testid={`tipo-provedor-${String(linha.id)}`} sx={{ height: 22 }} />
      </TableCell>
      <TableCell sx={{ ...celulaEstilo(), maxWidth: 260 }}>
        <Typography variant="caption" color="text.secondary" data-testid={`endpoint-provedor-${String(linha.id)}`} sx={{ wordBreak: "break-all" }}>
          {linha.endpoint && linha.endpoint.trim().length > 0 ? linha.endpoint : "—"}
        </Typography>
      </TableCell>
      <TableCell sx={celulaEstilo()}>
        <Chip
          size="small"
          label={linha.ativo ? "Ativo" : "Inativo"}
          color={linha.ativo ? "success" : "default"}
          data-testid={`ativo-provedor-${String(linha.id)}`}
          sx={{ height: 22 }}
        />
      </TableCell>
      <TableCell sx={celulaEstilo()} align="right">
        <Typography variant="body2" data-testid={`custo-provedor-${String(linha.id)}`}>
          {moedaBRL(linha.custoUnitarioCentavos)}
          {linha.unidadeCusto ? (
            <Typography component="span" variant="caption" color="text.secondary">
              {` /${linha.unidadeCusto}`}
            </Typography>
          ) : null}
        </Typography>
      </TableCell>
      <TableCell sx={celulaEstilo()}>
        {status === undefined ? (
          <Chip size="small" variant="outlined" label="consultando…" data-testid={`status-chave-${String(linha.id)}`} sx={{ height: 22 }} />
        ) : status === "erro" ? (
          <Chip size="small" color="warning" label="status indisponível" data-testid={`status-chave-${String(linha.id)}`} sx={{ height: 22 }} />
        ) : status.existe ? (
          <Chip
            size="small"
            color="success"
            label={`definida — v${String(status.versao ?? "?")} · ${dataTexto(status.atualizadoEm)}`}
            data-testid={`status-chave-${String(linha.id)}`}
            sx={{ height: 22, fontWeight: 700 }}
          />
        ) : (
          <Chip size="small" label="não definida" data-testid={`status-chave-${String(linha.id)}`} sx={{ height: 22 }} />
        )}
      </TableCell>
      <TableCell sx={celulaEstilo()} align="right">
        <Stack direction="row" spacing={0.75} justifyContent="flex-end" flexWrap="wrap" useFlexGap>
          <Button
            size="small"
            variant="contained"
            disabled={!ehAdmin || ocupado}
            onClick={() => onChave(linha)}
            data-testid={`botao-chave-${String(linha.id)}`}
            sx={{ minHeight: 36 }}
          >
            {chaveDefinida ? "Substituir chave" : "Definir chave"}
          </Button>
          <Button
            size="small"
            variant="outlined"
            disabled={!ehAdmin || !chaveDefinida || ocupado}
            onClick={() => onRotacionar(linha)}
            data-testid={`botao-rotacionar-${String(linha.id)}`}
            sx={{ minHeight: 36 }}
          >
            Rotacionar
          </Button>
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

const ProvedoresScreen: CustomScreenComponent = function ProvedoresScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`
  const podeEscrever = PERFIS_ESCRITA.includes(auth?.projeto?.perfil ?? "")
  /** Ações do cofre são admin-only no back (`@Roles("admin")`). */
  const ehAdmin = auth?.projeto?.perfil === "admin"

  const [linhas, setLinhas] = useState<ProvedorRow[]>([])
  const [statusChave, setStatusChave] = useState<Record<number, StatusChaveCofre | "erro">>({})
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  /** novo | editar-<id> | excluir-<id> | chave-<id> | rotacionar-<id>. */
  const [ocupado, setOcupado] = useState<string | null>(null)
  const [modalForm, setModalForm] = useState<ModalFormState | null>(null)
  const [modalChave, setModalChave] = useState<ModalChaveState | null>(null)
  const [modalRotacionar, setModalRotacionar] = useState<{ provedorId: number; provedorNome: string } | null>(null)
  const [modalExcluir, setModalExcluir] = useState<{ linhaId: number; linhaNome: string } | null>(null)
  const [erroForm, setErroForm] = useState<string | null>(null)
  /** Evita corrida de status entre recargas próximas (só a mais nova vale). */
  const geracaoStatusRef = useRef(0)

  // ---- Metadados de chave por linha (endpoint fino da subtarefa 1) ----------

  const carregarStatus = useCallback(
    async (ids: number[]): Promise<void> => {
      if (!bundle || ids.length === 0) return
      const geracao = ++geracaoStatusRef.current
      const resultados = await Promise.all(
        ids.map(async (id): Promise<[number, StatusChaveCofre | "erro"]> => {
          try {
            const resposta = await bundle.http.request<StatusChaveCofre>(
              "GET",
              `/cofre/provedores/${String(id)}/chave`,
              { auth: "access" },
            )
            return [id, { existe: resposta?.existe === true, versao: resposta?.versao, atualizadoEm: resposta?.atualizadoEm }]
          } catch {
            // Falha de metadado NÃO trava a grade: linha mostra "status indisponível".
            return [id, "erro"]
          }
        }),
      )
      if (geracao !== geracaoStatusRef.current) return
      setStatusChave((atual) => {
        const proximo = { ...atual }
        for (const [id, valor] of resultados) proximo[id] = valor
        return proximo
      })
    },
    [bundle],
  )

  // ---- Carga (CRUD genérico do escopo — leitura; segredo nunca passa daqui) -

  const carregar = useCallback(async () => {
    if (!bundle) {
      setCarregando(false)
      setErroCarga("Sessão indisponível — faça login para gerenciar provedores.")
      return
    }
    setCarregando(true)
    setErroCarga(null)
    try {
      const acumulo: ProvedorRow[] = []
      for (let pagina = 1; pagina <= PAGINAS_MAX; pagina++) {
        const resposta = await bundle.http.request<Paginacao<ProvedorRow>>(
          "GET",
          `${prefixo}/provedores_modelos`,
          { query: { page: pagina, pageSize: PAGINA_TAM }, auth: "access" },
        )
        const lote = resposta?.items ?? []
        acumulo.push(...lote)
        const total = typeof resposta?.total === "number" ? resposta.total : acumulo.length
        if (lote.length === 0 || acumulo.length >= total) break
      }
      // Mais recentes primeiro (mesma ordem da grade genérica por id desc).
      acumulo.sort((a, b) => Number(b.id) - Number(a.id))
      setLinhas(acumulo)
      void carregarStatus(acumulo.map((l) => Number(l.id)))
    } catch (erro) {
      setErroCarga(textoDoErro(erro))
    } finally {
      setCarregando(false)
    }
  }, [bundle, carregarStatus, prefixo])

  useEffect(() => {
    void carregar()
  }, [carregar])

  // ---- Criar / editar (CRUD genérico: chaveRef NUNCA entra no body) ---------

  const abrirNovo = useCallback(() => {
    setErroForm(null)
    setFeedback(null)
    setModalForm({
      modo: "novo",
      nome: "",
      tipo: "",
      endpoint: "",
      custoReais: "",
      unidadeCusto: "",
      ativo: true,
    })
  }, [])

  const abrirEditar = useCallback((linha: ProvedorRow) => {
    setErroForm(null)
    setFeedback(null)
    setModalForm({
      modo: "editar",
      linhaId: linha.id,
      nome: linha.nome ?? "",
      tipo: linha.tipo ?? "",
      endpoint: linha.endpoint ?? "",
      // centavos → reais para o FieldMoney (dados da linha, nunca segredo)
      custoReais:
        typeof linha.custoUnitarioCentavos === "number" && Number.isFinite(linha.custoUnitarioCentavos)
          ? linha.custoUnitarioCentavos / 100
          : "",
      unidadeCusto: linha.unidadeCusto ?? "",
      ativo: linha.ativo === true,
    })
  }, [])

  const submitForm = useCallback(async () => {
    if (!bundle || !modalForm || ocupado !== null) return
    const nome = modalForm.nome.trim()
    const tipoValido = TIPOS_PROVEDOR.some((t) => t.value === modalForm.tipo)
    const custoBruto = modalForm.custoReais === "" ? null : Number(modalForm.custoReais)
    const custoOk = custoBruto === null || (Number.isFinite(custoBruto) && custoBruto >= 0)

    if (nome.length === 0) {
      setErroForm("Nome é obrigatório.")
      return
    }
    if (!tipoValido) {
      setErroForm("Tipo deve ser um dos valores do enum: LLM, Imagem, Vídeo ou TTS.")
      return
    }
    if (!custoOk) {
      setErroForm("Custo unitário deve ser um valor em reais maior ou igual a zero.")
      return
    }

    const corpo: Record<string, unknown> = {
      nome,
      tipo: modalForm.tipo,
      ativo: modalForm.ativo,
    }
    const endpoint = modalForm.endpoint.trim()
    const unidade = modalForm.unidadeCusto.trim()
    if (modalForm.modo === "novo") {
      if (endpoint.length > 0) corpo.endpoint = endpoint
      if (unidade.length > 0) corpo.unidadeCusto = unidade
      if (custoBruto !== null) corpo.custoUnitarioCentavos = Math.round(custoBruto * 100)
    } else {
      // Em edição, campo opcional vazio vira null (limpa a coluna).
      corpo.endpoint = endpoint.length > 0 ? endpoint : null
      corpo.unidadeCusto = unidade.length > 0 ? unidade : null
      corpo.custoUnitarioCentavos = custoBruto === null ? null : Math.round(custoBruto * 100)
    }
    // `chaveRef` não existe aqui de propósito: insertable/editable false —
    // a chave é gravada só pelo fluxo do cofre, nunca pelo formulário.

    setOcupado(modalForm.modo === "novo" ? "novo" : `editar-${String(modalForm.linhaId)}`)
    setErroForm(null)
    try {
      if (modalForm.modo === "novo") {
        await bundle.http.request<unknown>("POST", `${prefixo}/provedores_modelos`, {
          body: corpo,
          auth: "access",
        })
        setFeedback({ tipo: "ok", titulo: `Provedor "${nome}" cadastrado — defina a chave no cofre pela ação "Definir chave".` })
      } else {
        await bundle.http.request<unknown>("PUT", `${prefixo}/provedores_modelos/${String(modalForm.linhaId)}`, {
          body: corpo,
          auth: "access",
        })
        setFeedback({ tipo: "ok", titulo: `Provedor "${nome}" atualizado.` })
      }
      setModalForm(null)
      await carregar()
    } catch (erro) {
      setErroForm(`Não foi possível salvar: ${textoDoErro(erro)}`)
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregar, modalForm, ocupado, prefixo])

  // ---- Excluir (CRUD genérico, com confirmação) -----------------------------

  const abrirExcluir = useCallback((linha: ProvedorRow) => {
    setFeedback(null)
    setModalExcluir({ linhaId: linha.id, linhaNome: linha.nome })
  }, [])

  const confirmarExcluir = useCallback(async () => {
    if (!bundle || !modalExcluir || ocupado !== null) return
    const { linhaId, linhaNome } = modalExcluir
    setOcupado(`excluir-${String(linhaId)}`)
    try {
      await bundle.http.request<unknown>("DELETE", `${prefixo}/provedores_modelos/${String(linhaId)}`, {
        auth: "access",
      })
      setModalExcluir(null)
      setFeedback({ tipo: "ok", titulo: `Provedor "${linhaNome}" removido.` })
      await carregar()
    } catch (erro) {
      setModalExcluir(null)
      setFeedback({ tipo: "erro", titulo: `Não foi possível excluir: ${textoDoErro(erro)}` })
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregar, modalExcluir, ocupado, prefixo])

  // ---- Chave no cofre (única via de entrada de segredo na tela) -------------

  const abrirChave = useCallback((linha: ProvedorRow) => {
    setFeedback(null)
    const estado = statusChave[linha.id]
    // Write-only: começa SEMPRE vazio — o valor atual nunca é buscado nem exibido.
    setModalChave({
      provedorId: linha.id,
      provedorNome: linha.nome,
      substituir: typeof estado === "object" && estado.existe === true,
      valor: "",
    })
  }, [statusChave])

  const confirmarChave = useCallback(async () => {
    if (!bundle || !modalChave || ocupado !== null) return
    // O valor vive em variável local da chamada; o state do modal é destruído
    // no fechamento (sucesso OU erro): resposta chegou, acabou.
    const valor = modalChave.valor
    if (valor.trim().length === 0) return
    const { provedorId, provedorNome } = modalChave
    setOcupado(`chave-${String(provedorId)}`)
    try {
      const resposta = await bundle.http.request<MetadadoSegredo>(
        "POST",
        "/cofre/segredos",
        { body: { chave: chaveCanonica(provedorId), valor }, auth: "access" },
      )
      setModalChave(null)
      setFeedback({
        tipo: "ok",
        titulo: `Chave de "${provedorNome}" cifrada no cofre${resposta?.versao ? ` (v${String(resposta.versao)})` : ""} — o valor nunca voltou para a tela.`,
      })
      // Pós-gravacao: grade volta a ler SÓ metadados no endpoint da subtarefa 1.
      await carregarStatus([provedorId])
    } catch (erro) {
      setModalChave(null)
      setFeedback({ tipo: "erro", titulo: `Gravação da chave falhou: ${textoDoErro(erro)}` })
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregarStatus, modalChave, ocupado])

  const abrirRotacionar = useCallback((linha: ProvedorRow) => {
    setFeedback(null)
    setModalRotacionar({ provedorId: linha.id, provedorNome: linha.nome })
  }, [])

  const confirmarRotacionar = useCallback(async () => {
    if (!bundle || !modalRotacionar || ocupado !== null) return
    const { provedorId, provedorNome } = modalRotacionar
    setOcupado(`rotacionar-${String(provedorId)}`)
    try {
      const resposta = await bundle.http.request<MetadadoSegredo>(
        "PATCH",
        "/cofre/segredos/rotacao",
        { body: { chave: chaveCanonica(provedorId) }, auth: "access" },
      )
      setModalRotacionar(null)
      setFeedback({
        tipo: "ok",
        titulo: `Chave de "${provedorNome}" rotacionada (re-cifrada no cofre)${resposta?.versao ? ` — v${String(resposta.versao)}` : ""}.`,
      })
      await carregarStatus([provedorId])
    } catch (erro) {
      setModalRotacionar(null)
      setFeedback({ tipo: "erro", titulo: `Rotação falhou: ${textoDoErro(erro)}` })
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregarStatus, modalRotacionar, ocupado])

  // ---- Derivados -------------------------------------------------------------

  const podeSalvarForm = useMemo(() => {
    if (!modalForm || ocupado !== null) return false
    return modalForm.nome.trim().length > 0 && TIPOS_PROVEDOR.some((t) => t.value === modalForm.tipo)
  }, [modalForm, ocupado])

  const podeConfirmarChave = useMemo(
    () => modalChave !== null && modalChave.valor.trim().length > 0 && ocupado === null,
    [modalChave, ocupado],
  )

  // ---- Render ----------------------------------------------------------------

  return (
    <Box
      data-testid="tela-provedores"
      sx={{
        maxWidth: 1100,
        mx: "auto",
        px: 1.5,
        pb: 6,
        width: "100%",
        boxSizing: "border-box",
        overflowX: "auto",
      }}
    >
      <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1} sx={{ mb: 0.5 }}>
        <Typography variant="h6" sx={{ fontWeight: 700 }}>
          Provedores &amp; Modelos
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
            data-testid="botao-novo-provedor"
            sx={{ minHeight: 44 }}
          >
            Novo provedor
          </Button>
        </Stack>
      </Stack>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 1.5 }}>
        Provedores/modelos de geração. A chave de API é cifrada no cofre no momento da ação: a grade
        mostra apenas o status (versão e data), nunca o valor — ele não aparece nesta tela nem fica
        guardada depois da resposta.
      </Typography>

      {!podeEscrever ? (
        <Alert severity="info" sx={{ mb: 1.5 }} data-testid="aviso-somente-leitura">
          Seu perfil consulta o catálogo; criar, editar, excluir e gravar chaves no cofre exigem
          admin (cofre) ou admin/gerente/operador (cadastro).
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
        <Paper variant="outlined" data-testid="vazio-provedores" sx={{ p: 3, textAlign: "center" }}>
          <Typography variant="body1" sx={{ fontWeight: 600 }}>
            Nenhum provedor cadastrado
          </Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            Cadastre em "Novo provedor" e depois defina a chave no cofre pela ação "Definir chave"
            (o valor da chave só passa pelo cofre — nunca por esta tela).
          </Typography>
        </Paper>
      ) : (
        <TableContainer component={Paper} variant="outlined" data-testid="grade-provedores">
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={celulaEstilo()}>Nome</TableCell>
                <TableCell sx={celulaEstilo()}>Tipo</TableCell>
                <TableCell sx={celulaEstilo()}>Endpoint</TableCell>
                <TableCell sx={celulaEstilo()}>Ativo</TableCell>
                <TableCell sx={celulaEstilo()} align="right">Custo unitário</TableCell>
                <TableCell sx={celulaEstilo()}>Chave (cofre)</TableCell>
                <TableCell sx={celulaEstilo()} align="right">Ações</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {linhas.map((linha) => (
                <LinhaProvedor
                  key={String(linha.id)}
                  linha={linha}
                  status={statusChave[linha.id]}
                  podeEscrever={podeEscrever}
                  ehAdmin={ehAdmin}
                  ocupado={ocupado !== null}
                  onChave={abrirChave}
                  onRotacionar={abrirRotacionar}
                  onEditar={abrirEditar}
                  onExcluir={abrirExcluir}
                />
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      {/* Modal: criar/editar — chaveRef está FORA por construção (REQ-D-004). */}
      <Dialog open={modalForm !== null} onClose={() => setModalForm(null)} maxWidth="sm" fullWidth>
        <DialogTitle>{modalForm?.modo === "editar" ? "Editar provedor" : "Novo provedor"}</DialogTitle>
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
                placeholder="Nome do provedor/modelo"
                slotProps={{ htmlInput: { "data-testid": "input-nome" } }}
              />
              <Box>
                <Typography variant="body2" fontWeight={700} sx={{ mb: 0.5 }}>
                  Tipo
                </Typography>
                <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 0.75 }} data-testid="seletor-tipo">
                  {TIPOS_PROVEDOR.map((tipo) => {
                    const ativoTipo = modalForm.tipo === tipo.value
                    return (
                      <Chip
                        key={tipo.value}
                        label={tipo.label}
                        color={ativoTipo ? "primary" : "default"}
                        variant={ativoTipo ? "filled" : "outlined"}
                        onClick={() => setModalForm((f) => (f ? { ...f, tipo: tipo.value } : f))}
                        data-testid={`chip-tipo-${tipo.value}`}
                      />
                    )
                  })}
                </Stack>
              </Box>
              <TextField
                label="Endpoint"
                value={modalForm.endpoint}
                onChange={(e) => setModalForm((f) => (f ? { ...f, endpoint: e.target.value } : f))}
                size="small"
                fullWidth
                placeholder="https://… (opcional)"
                slotProps={{ htmlInput: { "data-testid": "input-endpoint" } }}
              />
              <FieldMoney
                name="custoUnitarioCentavos"
                label="Custo unitário"
                value={modalForm.custoReais}
                onChange={(_name, valor) => setModalForm((f) => (f ? { ...f, custoReais: valor } : f))}
                currency="BRL"
                locale="pt-BR"
                helperText="Informe em reais (a coluna guarda centavos de BRL)"
              />
              <TextField
                label="Unidade de custo"
                value={modalForm.unidadeCusto}
                onChange={(e) => setModalForm((f) => (f ? { ...f, unidadeCusto: e.target.value } : f))}
                size="small"
                fullWidth
                placeholder="Ex.: token, imagem, segundo"
                slotProps={{ htmlInput: { "data-testid": "input-unidade" } }}
              />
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
              <Typography variant="caption" color="text.secondary" data-testid="aviso-chave-fora-do-form">
                A chave de API NÃO entra por aqui: ela é gravada só pela ação "Definir chave", que
                envia o valor uma única vez para o cofre.
              </Typography>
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

      {/* Modal: definir/substituir chave — campo ÚNICO write-only, enviado só no POST do cofre. */}
      <Dialog
        open={modalChave !== null}
        onClose={() => setModalChave(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>{modalChave?.substituir ? "Substituir chave no cofre" : "Definir chave no cofre"}</DialogTitle>
        <DialogContent>
          {modalChave && (
            <Stack spacing={1.5} sx={{ mt: 0.5 }}>
              <Typography variant="body2" color="text.secondary" data-testid="chave-alvo">
                Provedor: {modalChave.provedorNome} · chave canônica {chaveCanonica(modalChave.provedorId)}
              </Typography>
              <TextField
                label="Chave de API"
                type="password"
                value={modalChave.valor}
                onChange={(e) => setModalChave((m) => (m ? { ...m, valor: e.target.value } : m))}
                size="small"
                fullWidth
                autoComplete="new-password"
                placeholder="Cole a chave uma única vez"
                helperText="Enviada uma única vez, cifrada no cofre (aes-256-gcm, versao+1). Nada fica na tela depois da resposta."
                slotProps={{ htmlInput: { "data-testid": "input-chave" } }}
              />
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalChave(null)} data-testid="botao-cancelar-chave">
            Cancelar
          </Button>
          <Button
            variant="contained"
            onClick={() => void confirmarChave()}
            disabled={!podeConfirmarChave}
            data-testid="botao-confirmar-chave"
          >
            {ocupado !== null && ocupado.startsWith("chave-") ? "Cifrando…" : "Gravar no cofre"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Confirm: rotação (re-cifragem da chave existente — sem entrada de valor). */}
      <Dialog open={modalRotacionar !== null} onClose={() => setModalRotacionar(null)} maxWidth="xs" fullWidth>
        <DialogTitle>Rotacionar chave</DialogTitle>
        <DialogContent>
          {modalRotacionar && (
            <Typography variant="body2" data-testid="rotacionar-alvo">
              {`A chave do provedor "${modalRotacionar.provedorNome}" será re-cifrada no cofre com a chave-mestra atual (versão + 1). Nenhum valor é digitado ou devolvido.`}
            </Typography>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModalRotacionar(null)} data-testid="botao-cancelar-rotacionar">
            Cancelar
          </Button>
          <Button
            variant="contained"
            color="warning"
            onClick={() => void confirmarRotacionar()}
            disabled={ocupado !== null}
            data-testid="botao-confirmar-rotacionar"
          >
            {ocupado !== null && ocupado.startsWith("rotacionar-") ? "Rotacionando…" : "Rotacionar"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Confirm: excluir (CRUD genérico). */}
      <Dialog open={modalExcluir !== null} onClose={() => setModalExcluir(null)} maxWidth="xs" fullWidth>
        <DialogTitle>Excluir provedor</DialogTitle>
        <DialogContent>
          {modalExcluir && (
            <Typography variant="body2" data-testid="excluir-alvo">
              {`Remover "${modalExcluir.linhaNome}" do catálogo? Agentes que usam este modelo como padrão podem bloquear a exclusão (integridade referencial).`}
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
        Chave só via cofre (POST /cofre/segredos, write-only) · grade exibe somente metadados
        (versão/data) · custo unitário em centavos de BRL · o ponteiro do cofre
        nunca entra no formulário de cadastro/edição.
      </Typography>
    </Box>
  )
}

export default ProvedoresScreen
