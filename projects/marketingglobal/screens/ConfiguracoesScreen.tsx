/**
 * ConfiguracoesScreen — Configurações › Parâmetros & Brand Kit (macro #11,
 * subtarefa 5 — REQ-F-037/REQ-F-039).
 *
 * CRUD de `configuracoes` (chave única ≤191, valor json, descricao) com
 * editores estruturados para as chaves canônicas, no padrão das telas
 * custom deste macro (Provedores/Agentes/Contas). A grade genérica não
 * consegue:
 *
 * 1. garantir que `valor` saia SEMPRE como JSON válido na gravação — aqui o
 *    corpo POST/PUT leva o valor JS já parseado (coluna json do schema), e
 *    chave desconhecida passa por validação de parse no form com erro claro;
 * 2. dar forma conhecida às três chaves que alimentam a esteira:
 *    - `brandkit`: paleta (hex #RGB/#RRGGBB validada), fontes e tom da marca
 *      (campos documentados em lib-configuracoes.ts; extras como `logoUrl`
 *      são preservados por merge);
 *    - `voz_tts_padrao`: voz pt-BR default — a voz do fundador é BLOQUEADA
 *      no editor (regra faceless, SOUL: "NÃO uso a voz do Alexandre no TTS");
 *    - `termos_bloqueados`: chips de strings não vazias, com aviso explícito
 *      de que valem para o validador IMEDIATAMENTE (o resolvedor de
 *      `apps/api/src/modules/guardrails/termos-bloqueados.ts` não tem cache:
 *      cada validação lê o registro no momento — sem deploy/restart);
 * 3. traduzir o 409 de unicidade (`configuracoes_chave_unica`) em mensagem
 *    clara apontando o campo `chave` (a checagem local contra as linhas
 *    carregadas dá o mesmo feedback antes de chamar a API).
 *
 * Lista vazia em `termos_bloqueados` é estado válido e documentado: o
 * validador passa a aplicar apenas o fallback de `guardrails/tipos.ts`
 * (TERMOS_FACELESS_FALLBACK) — a geração não quebra.
 *
 * A declaração cadastro de referência (`configuracoes_cadastro` em
 * config.ts/config.json) permanece como fonte de verdade dos campos/máscaras
 * do CRUD genérico (precedente Provedores/Agentes). A tela grava exatamente
 * as mesmas colunas camelCase (chave, valor, descricao).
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
  IconButton,
  Paper,
  Stack,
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
import AddRoundedIcon from "@mui/icons-material/AddRounded"
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded"
import DeleteOutlineRoundedIcon from "@mui/icons-material/DeleteOutlineRounded"
import EditRoundedIcon from "@mui/icons-material/EditRounded"
import type { CustomScreenComponent } from "@biblioteca-global/ui"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { useAuth } from "../../../apps/web/src/auth/AuthContext"
import {
  CHAVE_MAX,
  SLOTS_PALETA,
  VELOCIDADE_MAX,
  VELOCIDADE_MIN,
  classeDeChave,
  entradaBrandKitVazia,
  entradaVozVazia,
  lerBrandKit,
  lerTermosBloqueados,
  lerVozTts,
  montarBrandKit,
  montarTermosBloqueados,
  montarVozTts,
  normalizarValorBruto,
  parseValorJson,
  textoDoValor,
  termosDeFallback,
  validarChave,
  type BrandKitEntrada,
  type SlotPaleta,
  type TermosResultado,
  type VozEntrada,
} from "./lib-configuracoes"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-configuracoes"

const SLUG = "marketingglobal"

const PAGINA_TAM = 100
const PAGINAS_MAX = 10

/** Perfis com escrita no CRUD genérico (mesma lista do back). */
const PERFIS_ESCRITA = ["admin", "gerente", "operador"]

/** Truncado do preview de valor na grade. */
const PREVIEW_MAX = 90

/** Rótulos amigáveis das chaves canônicas (chip na grade). */
const ROTULOS_CANONICAS: Record<string, string> = {
  brandkit: "Brand Kit",
  voz_tts_padrao: "Voz TTS",
  termos_bloqueados: "Termos bloqueados",
}

// ---------------------------------------------------------------------------
// Tipos (linhas camelCase do CRUD genérico — espelho schema.ts/configuracoes)
// ---------------------------------------------------------------------------

interface ConfigRow {
  id: number
  chave: string
  /** Coluna json: chega pronta (objeto/array) ou como string (mysql2). */
  valor: unknown
  descricao: string | null
}

interface Paginacao<T> {
  items?: T[]
  total?: number
}

// ---------------------------------------------------------------------------
// Utilidades de exibição/validação
// ---------------------------------------------------------------------------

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

/** 409 no CRUD de configuracoes só pode vir da unicidade de chave. */
function erroDeUnicidade(erro: unknown): boolean {
  const status = (erro as { status?: unknown })?.status
  return status === 409
}

interface Feedback {
  tipo: "ok" | "erro" | "info"
  titulo: string
}

// ---------------------------------------------------------------------------
// Estado do modal (todos os editores vivem juntos; a classe da chave decide
// qual é exibido e qual é serializado no save — trocar a chave no formulário
// não perde o que foi digitado nos outros)
// ---------------------------------------------------------------------------

interface ModalFormState {
  modo: "novo" | "editar"
  linhaId: number | null
  chave: string
  descricao: string
  brandkit: BrandKitEntrada
  voz: VozEntrada
  termos: string[]
  /** Texto em digitação no campo de novo chip. */
  termosEntrada: string
  /** Texto do editor JSON (chaves desconhecidas). */
  jsonTexto: string
}

interface ModalExcluirState {
  linhaId: number
  linhaChave: string
  canonical: boolean
}

function celulaEstilo(): object {
  return { borderBottom: 1, borderColor: "divider", py: 0.75 }
}

// ---------------------------------------------------------------------------
// Editor estruturado: brandkit
// ---------------------------------------------------------------------------

function EditorBrandKit(props: {
  entrada: BrandKitEntrada
  onChange: (e: BrandKitEntrada) => void
}): ReactNode {
  const { entrada, onChange } = props
  const setPaleta = (slot: SlotPaleta, valor: string) =>
    onChange({ ...entrada, paleta: { ...entrada.paleta, [slot]: valor } })
  return (
    <Stack spacing={1.5} data-testid="editor-brandkit">
      <Typography variant="caption" color="text.secondary">
        Brand Kit — campos documentados: paleta hex (#RGB ou #RRGGBB), fontes (título/corpo) e tom
        da marca. Campos extras já presentes no registro (ex.: logoUrl, assinatura) são preservados
        ao salvar.
      </Typography>
      <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 1 }}>
        {SLOTS_PALETA.map(([slot, rotulo]) => (
          <TextField
            key={slot}
            size="small"
            label={`Cor ${rotulo}`}
            value={entrada.paleta[slot] ?? ""}
            onChange={(e) => setPaleta(slot, e.target.value)}
            placeholder="#RRGGBB"
            sx={{ width: 160 }}
            slotProps={{ htmlInput: { "data-testid": `input-paleta-${slot}`, maxLength: 9 } }}
          />
        ))}
      </Stack>
      <Stack direction="row" spacing={1} sx={{ gap: 1 }}>
        <TextField
          size="small"
          label="Fonte — título"
          value={entrada.fonteTitulo}
          onChange={(e) => onChange({ ...entrada, fonteTitulo: e.target.value })}
          sx={{ flex: 1, minWidth: 180 }}
          slotProps={{ htmlInput: { "data-testid": "input-fonte-titulo" } }}
        />
        <TextField
          size="small"
          label="Fonte — corpo"
          value={entrada.fonteCorpo}
          onChange={(e) => onChange({ ...entrada, fonteCorpo: e.target.value })}
          sx={{ flex: 1, minWidth: 180 }}
          slotProps={{ htmlInput: { "data-testid": "input-fonte-corpo" } }}
        />
      </Stack>
      <TextField
        size="small"
        label="Tom da marca"
        value={entrada.tom}
        onChange={(e) => onChange({ ...entrada, tom: e.target.value })}
        multiline
        minRows={2}
        fullWidth
        placeholder="ex.: direto, técnico, sem enrolação, pt-BR"
        slotProps={{ htmlInput: { "data-testid": "input-tom-marca" } }}
      />
    </Stack>
  )
}

// ---------------------------------------------------------------------------
// Editor estruturado: voz_tts_padrao
// ---------------------------------------------------------------------------

function EditorVoz(props: {
  entrada: VozEntrada
  onChange: (e: VozEntrada) => void
}): ReactNode {
  const { entrada, onChange } = props
  return (
    <Stack spacing={1.5} data-testid="editor-voz">
      <Typography variant="caption" color="text.secondary">
        Voz padrão do TTS — usada por novos jobs de vídeo/áudio quando a etapa não tem override.
        Idioma fixo: pt-BR.
      </Typography>
      <TextField
        size="small"
        label="Voz padrão"
        value={entrada.voz}
        onChange={(e) => onChange({ ...entrada, voz: e.target.value })}
        required
        fullWidth
        placeholder="identificador da voz sintética pt-BR (ex.: nova-brazil-1)"
        helperText="Identificador da voz no provider TTS ativo"
        slotProps={{ htmlInput: { "data-testid": "input-voz-padrao" } }}
      />
      <TextField
        size="small"
        label="Velocidade (opcional)"
        value={entrada.velocidade}
        onChange={(e) => onChange({ ...entrada, velocidade: e.target.value })}
        sx={{ width: 200 }}
        helperText={`Entre ${String(VELOCIDADE_MIN)} e ${String(VELOCIDADE_MAX)}`}
        slotProps={{ htmlInput: { "data-testid": "input-voz-velocidade", inputMode: "decimal" } }}
      />
      <Typography variant="caption" color="text.secondary" data-testid="nota-idioma-ptbr">
        O valor grava <b>idioma: &quot;pt-BR&quot;</b> automaticamente — o campo não é editável.
      </Typography>
      <Alert severity="warning" data-testid="aviso-voz-fundador" sx={{ py: 0.25 }}>
        <Typography variant="body2">
          Regra faceless: nenhum clone ou referência à voz do fundador é aceito aqui — sempre voz
          sintética padrão.
        </Typography>
      </Alert>
    </Stack>
  )
}

// ---------------------------------------------------------------------------
// Editor estruturado: termos_bloqueados (chips)
// ---------------------------------------------------------------------------

function EditorTermos(props: {
  termos: string[]
  entrada: string
  aviso: string | null
  onEntradaChange: (texto: string) => void
  onAdicionar: () => void
  onRemover: (index: number) => void
}): ReactNode {
  const { termos, entrada, aviso, onEntradaChange, onAdicionar, onRemover } = props
  const fallback = termosDeFallback()
  return (
    <Stack spacing={1.5} data-testid="editor-termos">
      <Alert severity="warning" data-testid="aviso-termos-imediatos" sx={{ py: 0.25 }}>
        <Typography variant="body2">
          <b>Effect imediato, sem deploy:</b> o validador faceless lê esta lista no momento de cada
          verificação (resolvedor sem cache em guardrails/termos-bloqueados.ts). Salvar aqui muda o
          resultado da próxima validação na hora — sem restart.
        </Typography>
      </Alert>
      <Stack direction="row" spacing={1} alignItems="flex-start" sx={{ gap: 1 }}>
        <TextField
          size="small"
          label="Novo termo"
          value={entrada}
          onChange={(e) => onEntradaChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              onAdicionar()
            }
          }}
          sx={{ flex: 1, minWidth: 220 }}
          slotProps={{ htmlInput: { "data-testid": "input-novo-termo" } }}
        />
        <Button
          size="small"
          variant="outlined"
          startIcon={<AddRoundedIcon />}
          onClick={onAdicionar}
          data-testid="botao-adicionar-termo"
          sx={{ minHeight: 40 }}
        >
          Adicionar
        </Button>
      </Stack>
      {aviso ? (
        <Typography variant="caption" color="error" data-testid="aviso-termo-invalido">
          {aviso}
        </Typography>
      ) : null}
      {termos.length === 0 ? (
        <Typography variant="body2" color="text.secondary" data-testid="termos-vazios">
          Nenhum termo próprio na lista — o validador aplica apenas o fallback documentado.
        </Typography>
      ) : (
        <Stack direction="row" spacing={0.75} sx={{ flexWrap: "wrap", gap: 0.75 }} data-testid="lista-chips">
          {termos.map((termo, index) => (
            <Chip
              key={`${termo}-${String(index)}`}
              label={termo}
              size="small"
              onDelete={() => onRemover(index)}
              deleteIcon={<DeleteOutlineRoundedIcon />}
              data-testid={`chip-termo-${String(index)}`}
            />
          ))}
        </Stack>
      )}
      <Typography variant="caption" color="text.secondary" data-testid="aviso-fallback-termos">
        Lista vazia é válida e mantém o fallback documentado do validador
        {fallback.length > 0 ? ` (${fallback.join(", ")})` : ""} — a geração não quebra.
      </Typography>
    </Stack>
  )
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

const ConfiguracoesScreen: CustomScreenComponent = function ConfiguracoesScreen(): ReactNode {
  const bundle = useApi()
  const auth = useAuth()
  const prefixo = `/${auth?.projeto?.slug ?? SLUG}`
  const podeEscrever = PERFIS_ESCRITA.includes(auth?.projeto?.perfil ?? "")

  const [linhas, setLinhas] = useState<ConfigRow[]>([])
  const [carregando, setCarregando] = useState(true)
  const [erroCarga, setErroCarga] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  /** `novo` | `editar-<id>` | `excluir-<id>` | null. */
  const [ocupado, setOcupado] = useState<string | null>(null)
  const [modalForm, setModalForm] = useState<ModalFormState | null>(null)
  const [modalExcluir, setModalExcluir] = useState<ModalExcluirState | null>(null)
  const [erroForm, setErroForm] = useState<string | null>(null)
  /** Aviso pontual do editor de termos (chip vazio/duplicado). */
  const [avisoTermo, setAvisoTermo] = useState<string | null>(null)

  const geracaoCargaRef = useRef(0)

  const classeAtual = useMemo(
    () => (modalForm === null ? "desconhecida" : classeDeChave(modalForm.chave)),
    [modalForm],
  )

  // ---- Carga ---------------------------------------------------------------

  const carregar = useCallback(async () => {
    if (!bundle) {
      setCarregando(false)
      setErroCarga("Sessão indisponível — faça login para gerenciar configurações.")
      return
    }
    const geracao = ++geracaoCargaRef.current
    setCarregando(true)
    setErroCarga(null)
    try {
      const acumulo: ConfigRow[] = []
      // Páginas de até 100 (limite do CRUD genérico); o catálogo é pequeno.
      for (let pagina = 1; pagina <= PAGINAS_MAX; pagina++) {
        const resposta = await bundle.http.request<Paginacao<ConfigRow>>(
          "GET",
          `${prefixo}/configuracoes`,
          { query: { page: pagina, pageSize: PAGINA_TAM }, auth: "access" },
        )
        const lote = resposta?.items ?? []
        acumulo.push(...lote)
        const total = typeof resposta?.total === "number" ? resposta.total : acumulo.length
        if (lote.length === 0 || acumulo.length >= total) break
      }
      if (geracao !== geracaoCargaRef.current) return
      // Mais recentes primeiro (mesma ordem da grade genérica por id desc).
      acumulo.sort((a, b) => Number(b.id) - Number(a.id))
      setLinhas(acumulo)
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

  // ---- Modal: abrir ----------------------------------------------------------

  const abrirNovo = useCallback(() => {
    setErroForm(null)
    setAvisoTermo(null)
    setFeedback(null)
    setModalForm({
      modo: "novo",
      linhaId: null,
      chave: "",
      descricao: "",
      brandkit: entradaBrandKitVazia(),
      voz: entradaVozVazia(),
      termos: [],
      termosEntrada: "",
      jsonTexto: "",
    })
  }, [])

  const abrirEditar = useCallback((linha: ConfigRow) => {
    setErroForm(null)
    setAvisoTermo(null)
    setFeedback(null)
    // Inicializa TODOS os editores a partir do valor atual (best-effort por
    // tipo): trocar a chave no formulário entre canônicas não perde dados.
    setModalForm({
      modo: "editar",
      linhaId: Number(linha.id),
      chave: linha.chave ?? "",
      descricao: linha.descricao ?? "",
      brandkit: lerBrandKit(linha.valor),
      voz: lerVozTts(linha.valor),
      termos: lerTermosBloqueados(linha.valor),
      termosEntrada: "",
      jsonTexto: textoDoValor(normalizarValorBruto(linha.valor)),
    })
  }, [])

  // ---- Editor de termos ------------------------------------------------------

  const adicionarTermo = useCallback(() => {
    if (!modalForm) return
    const bruto = modalForm.termosEntrada.trim()
    if (bruto.length === 0) {
      setAvisoTermo("Termo não pode ser vazio — strings não vazias apenas.")
      return
    }
    const resultado = montarTermosBloqueados([...modalForm.termos, bruto])
    if (!resultado.ok) {
      setAvisoTermo(resultado.erros[0] ?? "Termo inválido.")
      return
    }
    setAvisoTermo(null)
    setModalForm({ ...modalForm, termos: resultado.valor ?? [], termosEntrada: "" })
  }, [modalForm])

  const removerTermo = useCallback((index: number) => {
    setAvisoTermo(null)
    setModalForm((f) => (f ? { ...f, termos: f.termos.filter((_, i) => i !== index) } : f))
  }, [])

  // ---- Salvar ------------------------------------------------------------------

  const submitForm = useCallback(async () => {
    if (!bundle || !modalForm || ocupado !== null) return
    const chave = modalForm.chave.trim()
    const classe = classeDeChave(chave)

    const erros: string[] = []
    const erroChave = validarChave(chave, linhas, modalForm.linhaId)
    if (erroChave) erros.push(erroChave)

    // Serializa o valor conforme a classe da chave (sempre JSON válido).
    let valor: unknown
    let naoSalvar = false
    if (classe === "brandkit") {
      const r = montarBrandKit(modalForm.brandkit)
      if (!r.ok) {
        erros.push(...r.erros)
        naoSalvar = true
      }
      valor = r.valor
    } else if (classe === "voz_tts_padrao") {
      const r = montarVozTts(modalForm.voz)
      if (!r.ok) {
        erros.push(...r.erros)
        naoSalvar = true
      }
      valor = r.valor
    } else if (classe === "termos_bloqueados") {
      // O texto em digitação entra na lista (nada digitado se perde).
      const combinados =
        modalForm.termosEntrada.trim().length > 0
          ? [...modalForm.termos, modalForm.termosEntrada]
          : modalForm.termos
      const r: TermosResultado = montarTermosBloqueados(combinados)
      if (!r.ok) {
        erros.push(...r.erros)
        naoSalvar = true
      }
      valor = r.valor ?? []
      setAvisoTermo(null)
    } else {
      const r = parseValorJson(modalForm.jsonTexto)
      if (!r.ok) {
        erros.push(r.erro)
        naoSalvar = true
      }
      valor = r.ok ? r.valor : null
    }

    if (erros.length > 0 || naoSalvar) {
      setErroForm(erros.join(" "))
      return
    }

    const corpo: Record<string, unknown> = {
      chave,
      valor: valor ?? null,
      descricao: modalForm.descricao.trim().length > 0 ? modalForm.descricao.trim() : null,
    }
    const alvo =
      modalForm.modo === "novo"
        ? `${prefixo}/configuracoes`
        : `${prefixo}/configuracoes/${String(modalForm.linhaId)}`

    setOcupado(modalForm.modo === "novo" ? "novo" : `editar-${String(modalForm.linhaId)}`)
    setErroForm(null)
    try {
      await bundle.http.request<unknown>(
        modalForm.modo === "novo" ? "POST" : "PUT",
        alvo,
        { body: corpo, auth: "access" },
      )
      const sufixoImediato =
        classe === "termos_bloqueados"
          ? " — os termos já valem para a próxima validação, sem deploy."
          : classe === "voz_tts_padrao"
            ? " — novos jobs sem override passam a usar esta voz."
            : ""
      setFeedback({
        tipo: "ok",
        titulo: `Configuração "${chave}" ${modalForm.modo === "novo" ? "criada" : "atualizada"}.${sufixoImediato}`,
      })
      setModalForm(null)
      await carregar()
    } catch (erro) {
      setErroForm(
        erroDeUnicidade(erro)
          ? `Não foi possível salvar: já existe uma configuração com a chave "${chave}" — a chave é única. Edite o registro existente ou escolha outra.`
          : `Não foi possível salvar: ${textoDoErro(erro)}`,
      )
    } finally {
      setOcupado(null)
    }
  }, [bundle, carregar, linhas, modalForm, ocupado, prefixo])

  // ---- Excluir ------------------------------------------------------------------

  const abrirExcluir = useCallback((linha: ConfigRow) => {
    setFeedback(null)
    setModalExcluir({
      linhaId: Number(linha.id),
      linhaChave: linha.chave,
      canonical: classeDeChave(linha.chave) !== "desconhecida",
    })
  }, [])

  const confirmarExcluir = useCallback(async () => {
    if (!bundle || !modalExcluir || ocupado !== null) return
    const { linhaId, linhaChave } = modalExcluir
    setOcupado(`excluir-${String(linhaId)}`)
    try {
      await bundle.http.request<unknown>(
        "DELETE",
        `${prefixo}/configuracoes/${String(linhaId)}`,
        { auth: "access" },
      )
      setModalExcluir(null)
      setFeedback({ tipo: "ok", titulo: `Configuração "${linhaChave}" removida.` })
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

  // ---- Render ---------------------------------------------------------------------

  return (
    <Box sx={{ p: 0.5 }}>
      <Stack
        direction="row"
        alignItems="center"
        justifyContent="space-between"
        spacing={1}
        sx={{ mb: 1, flexWrap: "wrap", gap: 1 }}
      >
        <Typography variant="h6" sx={{ fontWeight: 800 }}>
          Parâmetros &amp; Brand Kit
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
            data-testid="botao-nova-configuracao"
            sx={{ minHeight: 44 }}
          >
            Nova configuração
          </Button>
        </Stack>
      </Stack>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 1.5 }}>
        Registros chave/valor do sistema. Chaves canônicas ganham editor estruturado: brandkit
        (paleta hex, fontes, tom), voz_tts_padrao (voz pt-BR default — nunca a voz do fundador) e
        termos_bloqueados (chips). Qualquer outra chave é editada como JSON validado no formulário.
      </Typography>

      {!podeEscrever ? (
        <Alert severity="info" sx={{ mb: 1.5 }} data-testid="aviso-somente-leitura">
          Seu perfil consulta os parâmetros; criar, editar e excluir exigem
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
        <Paper variant="outlined" data-testid="vazio-configuracoes" sx={{ p: 3, textAlign: "center" }}>
          <Typography variant="body1" sx={{ fontWeight: 600 }}>
            Nenhuma configuração cadastrada
          </Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            Crie em &quot;Nova configuração&quot; — brandkit, voz_tts_padrao e termos_bloqueados
            têm editor estruturado; demais chaves aceitam JSON livre validado.
          </Typography>
        </Paper>
      ) : (
        <TableContainer component={Paper} variant="outlined" data-testid="grade-configuracoes">
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={celulaEstilo()}>ID</TableCell>
                <TableCell sx={celulaEstilo()}>Chave</TableCell>
                <TableCell sx={celulaEstilo()}>Descrição</TableCell>
                <TableCell sx={celulaEstilo()}>Valor (json)</TableCell>
                <TableCell sx={celulaEstilo()} align="right">Ações</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {linhas.map((linha) => {
                const classe = classeDeChave(linha.chave)
                const preview = textoDoValor(normalizarValorBruto(linha.valor), true)
                const truncado =
                  preview.length > PREVIEW_MAX ? `${preview.slice(0, PREVIEW_MAX)}…` : preview
                return (
                  <TableRow key={String(linha.id)} data-testid={`linha-config-${String(linha.id)}`}>
                    <TableCell sx={celulaEstilo()}>{String(linha.id)}</TableCell>
                    <TableCell sx={celulaEstilo()}>
                      <Stack direction="row" spacing={0.75} alignItems="center" sx={{ gap: 0.75 }}>
                        <Typography variant="body2" sx={{ fontWeight: 700 }} data-testid={`chave-config-${String(linha.id)}`}>
                          {linha.chave}
                        </Typography>
                        {classe !== "desconhecida" ? (
                          <Chip
                            size="small"
                            label={ROTULOS_CANONICAS[classe] ?? classe}
                            color="primary"
                            variant="outlined"
                            data-testid={`chip-canonical-${String(linha.id)}`}
                          />
                        ) : (
                          <Chip
                            size="small"
                            label="JSON livre"
                            variant="outlined"
                            data-testid={`chip-livre-${String(linha.id)}`}
                          />
                        )}
                      </Stack>
                    </TableCell>
                    <TableCell sx={celulaEstilo()}>
                      <Typography variant="body2" sx={{ color: "text.secondary" }}>
                        {linha.descricao ?? "—"}
                      </Typography>
                    </TableCell>
                    <TableCell sx={celulaEstilo()}>
                      <Typography
                        variant="caption"
                        data-testid={`valor-preview-${String(linha.id)}`}
                        sx={{ fontFamily: "monospace", display: "block", wordBreak: "break-all" }}
                      >
                        {truncado.length > 0 ? truncado : "—"}
                      </Typography>
                    </TableCell>
                    <TableCell sx={celulaEstilo()} align="right">
                      <IconButton
                        size="small"
                        onClick={() => abrirEditar(linha)}
                        disabled={!podeEscrever || ocupado !== null}
                        data-testid={`botao-editar-${String(linha.id)}`}
                        sx={{ minHeight: 44, minWidth: 44 }}
                      >
                        <EditRoundedIcon fontSize="small" />
                      </IconButton>
                      <IconButton
                        size="small"
                        color="error"
                        onClick={() => abrirExcluir(linha)}
                        disabled={!podeEscrever || ocupado !== null}
                        data-testid={`botao-excluir-${String(linha.id)}`}
                        sx={{ minHeight: 44, minWidth: 44 }}
                      >
                        <DeleteOutlineRoundedIcon fontSize="small" />
                      </IconButton>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      {/* Modal: criar/editar — editor estruturado por chave canônica, JSON p/ demais. */}
      <Dialog open={modalForm !== null} onClose={() => setModalForm(null)} maxWidth="md" fullWidth>
        <DialogTitle>
          {modalForm?.modo === "editar" ? "Editar configuração" : "Nova configuração"}
        </DialogTitle>
        <DialogContent>
          {modalForm && (
            <Stack spacing={2} sx={{ mt: 0.5 }}>
              {erroForm ? (
                <Alert severity="error" data-testid="erro-form">
                  {erroForm}
                </Alert>
              ) : null}
              <TextField
                size="small"
                label="Chave"
                value={modalForm.chave}
                onChange={(e) => setModalForm((f) => (f ? { ...f, chave: e.target.value } : f))}
                required
                fullWidth
                placeholder="ex.: brandkit, voz_tts_padrao, termos_bloqueados, ou outra"
                helperText="Única — chaves canônicas ganham editor estruturado automaticamente"
                slotProps={{ htmlInput: { "data-testid": "input-chave", maxLength: CHAVE_MAX } }}
              />

              {classeAtual === "brandkit" ? (
                <EditorBrandKit
                  entrada={modalForm.brandkit}
                  onChange={(e) => setModalForm((f) => (f ? { ...f, brandkit: e } : f))}
                />
              ) : null}

              {classeAtual === "voz_tts_padrao" ? (
                <EditorVoz
                  entrada={modalForm.voz}
                  onChange={(e) => setModalForm((f) => (f ? { ...f, voz: e } : f))}
                />
              ) : null}

              {classeAtual === "termos_bloqueados" ? (
                <EditorTermos
                  termos={modalForm.termos}
                  entrada={modalForm.termosEntrada}
                  aviso={avisoTermo}
                  onEntradaChange={(t) =>
                    setModalForm((f) => (f ? { ...f, termosEntrada: t } : f))
                  }
                  onAdicionar={adicionarTermo}
                  onRemover={removerTermo}
                />
              ) : null}

              {classeAtual === "desconhecida" ? (
                <Stack spacing={0.5} data-testid="editor-json">
                  <TextField
                    size="small"
                    label="Valor (JSON)"
                    value={modalForm.jsonTexto}
                    onChange={(e) =>
                      setModalForm((f) => (f ? { ...f, jsonTexto: e.target.value } : f))
                    }
                    multiline
                    minRows={8}
                    fullWidth
                    placeholder='{ ex.: { "limite_itens": 50 } }'
                    helperText="JSON livre conforme a chave — o parse é validado antes de salvar; vazio grava valor nulo."
                    slotProps={{
                      htmlInput: {
                        "data-testid": "input-json-valor",
                        style: { fontFamily: "monospace", fontSize: 13 },
                      },
                    }}
                  />
                </Stack>
              ) : null}

              <TextField
                size="small"
                label="Descrição"
                value={modalForm.descricao}
                onChange={(e) => setModalForm((f) => (f ? { ...f, descricao: e.target.value } : f))}
                fullWidth
                multiline
                minRows={1}
                placeholder="Para que serve este parâmetro — o próximo leitor agradece"
                slotProps={{ htmlInput: { "data-testid": "input-descricao" } }}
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
        <DialogTitle>Excluir configuração</DialogTitle>
        <DialogContent>
          {modalExcluir && (
            <Stack spacing={1}>
              <Typography variant="body2" data-testid="excluir-alvo">
                {`Remover "${modalExcluir.linhaChave}" do sistema? A esteira lê este registro pelo nome da chave.`}
              </Typography>
              {modalExcluir.canonical ? (
                <Typography variant="caption" color="text.secondary" data-testid="excluir-aviso-canonical">
                  {classeDeChave(modalExcluir.linhaChave) === "termos_bloqueados"
                    ? "Sem o registro, o validador faceless passa a aplicar apenas o fallback documentado (a checagem nunca desliga)."
                    : classeDeChave(modalExcluir.linhaChave) === "voz_tts_padrao"
                      ? "Sem o registro, novos jobs TTS ficam sem voz padrão configurável até recriar."
                      : "Sem o registro, as próximas gerações ficam sem brand kit estruturado até recriar."}
                </Typography>
              ) : null}
            </Stack>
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
        Chave única ≤ {String(CHAVE_MAX)} caracteres (validada no backend — duplicidade retorna
        erro claro aqui) · valor sempre JSON válido (parse obrigatório no form) · brandkit: cores
        hex #RGB/#RRGGBB, fontes e tom documentados · voz_tts_padrao: sempre pt-BR, nunca a voz do
        fundador · termos_bloqueados valem para o validador imediatamente, sem deploy · lista de
        termos vazia mantém o fallback documentado do validador
      </Typography>
    </Box>
  )
}

export default ConfiguracoesScreen
