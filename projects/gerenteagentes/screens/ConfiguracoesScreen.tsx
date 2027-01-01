import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Autocomplete, Alert, Box, Button, Chip, CircularProgress, Divider, FormControl, FormControlLabel, InputLabel, MenuItem, Paper, Select, Stack, Switch, Tab, Tabs, TextField, Typography } from "@mui/material"
import { AddRounded, ArrowDownwardRounded, ArrowUpwardRounded, DeleteRounded, SaveRounded } from "@mui/icons-material"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { getSupportedTimezones } from "../src/shared/timezone"

export const componentId = "gerenteagentes-configuracoes"

type Configuracao = {
  chave: string
  tipo: "number" | "string" | "boolean"
  valor: number | string | boolean
  valorPadrao: number | string | boolean
  regraValidacao: string
  descricao: string
  editavel: true
  atualizadoEm: string | null
}

function unidade(chave: string): string | undefined {
  return chave.endsWith("_ms") ? "ms" : chave.endsWith("_workers") || chave.endsWith("_per_project") ? "tarefas" : undefined
}

function limites(regra: string): { min?: number; max?: number } {
  const match = regra.match(/entre (\d+) e (\d+)/)
  return match ? { min: Number(match[1]), max: Number(match[2]) } : {}
}

/**
 * Configurações do Motor.
 *
 * Aba "Parâmetros": parâmetros operacionais do Motor (chave/valor).
 * Aba "MODELOS": configuração GLOBAL da fila de modelos — mesma estrutura da
 * tela de modelos do projeto, porém ao salvar propaga para todos os projetos.
 * A edição individual por projeto continua disponível na tela de cada projeto.
 * Aba "Providers": limites máximos de paralelismo por provider (execuções,
 * análises e desenvolvimentos). A lista de providers é a mesma da tela de
 * modelos do projeto (fonte: catálogo do Console via /providers-limites).
 * Aba "Revisão de plano": flag por projeto `plan_review_enabled`
 * (projeto_motor_config, migration 0161 — funcionalidade 9): liga/desliga a
 * etapa de revisão do plano do analista sem redeploy. O revisor usa a cadeia
 * de modelos configurada para o MONITOR no projeto — nenhum modelo é
 * hardcoded nem filtrado em código (escolha 100% na tela; decisão fechada
 * com o Alexandre em 28/12/2026).
 * Permissões: os endpoints exigem admin/gerente (mesma RBAC das demais abas);
 * o painel exibe o erro devolvido pela API quando o usuário não pode gravar.
 */

// ── MODELOS (configuração global) ────────────────────────────────────────────

type ModelSelectionTipo = "DEV" | "ANALYST" | "MONITOR" | "POSTDEPLOY"

const MODEL_TIPOS: readonly ModelSelectionTipo[] = ["DEV", "ANALYST", "MONITOR", "POSTDEPLOY"]

const TIPO_LABEL: Record<ModelSelectionTipo, string> = {
  DEV: "Dev (implementação)",
  ANALYST: "Analyst (análise)",
  MONITOR: "Monitor (acompanhamento)",
  POSTDEPLOY: "Pós-deploy (auditoria)",
}

/**
 * Diretriz do Alexandre (2026-12-15) para a cadeia Pós-deploy — mesma nota da
 * tela de modelos do projeto (ModelSelectionScreen): aceita provedores
 * EXCLUSIVOS da auditoria para que o modelo local pesado nunca dispute
 * hardware com o pipeline.
 */
const NOTA_PROVEDORES_EXCLUSIVOS_POSTDEPLOY =
  "Diretriz do Alexandre: a cadeia Pós-deploy aceita provedores EXCLUSIVOS da auditoria " +
  "(ex.: vllm-4090, llama-cpu-125b — hoje fora de DEV/ANALYST/MONITOR), para que o " +
  "modelo local pesado nunca dispute hardware com o pipeline. Sem linhas POSTDEPLOY " +
  "salvas, a auditoria usa a cadeia Monitor (fallback retrocompatível)."

type ModelSelectionEntry = { ordem: number; provider: string; model: string; enabled: boolean }

type GlobalModelSelection = Record<ModelSelectionTipo, ModelSelectionEntry[]>

type EntradaEditavel = { provider: string; model: string; enabled: boolean }

type Filas = Record<ModelSelectionTipo, EntradaEditavel[]>

type ConsoleModelo = { id: string; name: string; provider: string; alias?: string }

type Propagacao = {
  configuracaoGlobal?: GlobalModelSelection
  resultadoPropagacao?: { sucesso: boolean; totalProjetos: number }
  projetosAplicados?: Array<{ projectKey: string; tipos: ModelSelectionTipo[] }>
  errosPorProjeto?: Array<{ projectKey: string; error: string }>
  mensagem?: string
}

const filasVazias = (): Filas => ({ DEV: [], ANALYST: [], MONITOR: [], POSTDEPLOY: [] })

function paraEditavel(config: GlobalModelSelection): Filas {
  const resultado = filasVazias()
  for (const tipo of MODEL_TIPOS) {
    resultado[tipo] = (config[tipo] ?? []).map(({ provider, model, enabled }) => ({ provider, model, enabled }))
  }
  return resultado
}

/** Providers distintos na ordem de aparição nos modelos do console. */
function providersDe(lista: ConsoleModelo[]): string[] {
  const vistos = new Set<string>()
  const ordenados: string[] = []
  for (const m of lista) {
    if (!m.provider || vistos.has(m.provider)) continue
    vistos.add(m.provider)
    ordenados.push(m.provider)
  }
  return ordenados
}

function GlobalModelSelectionPanel(): ReactNode {
  const api = useApi()
  const [tipo, setTipo] = useState<ModelSelectionTipo>("DEV")
  const [filas, setFilas] = useState<Filas>(filasVazias)
  const [modelos, setModelos] = useState<ConsoleModelo[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [resultado, setResultado] = useState<Propagacao | null>(null)

  const carregar = useCallback(async () => {
    if (!api) return
    setLoading(true); setError(null)
    try {
      const [global, modelosRes] = await Promise.all([
        api.http.request<{ ok?: boolean; configuracaoGlobal?: GlobalModelSelection }>("GET", "/gerenteagentes/model-selection/global", { auth: "access" }),
        api.http.request<ConsoleModelo[] | { models?: ConsoleModelo[] }>("GET", "/gerenteagentes/modelos-console", { auth: "access" }).catch(() => [] as ConsoleModelo[]),
      ])
      if (!global.configuracaoGlobal) throw new Error("Resposta sem configuração global")
      setFilas(paraEditavel(global.configuracaoGlobal))
      setModelos(Array.isArray(modelosRes) ? modelosRes : (modelosRes.models ?? []))
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao carregar modelos globais") }
    finally { setLoading(false) }
  }, [api])

  useEffect(() => { void carregar() }, [carregar])

  const providers = useMemo(() => providersDe(modelos), [modelos])
  const modelosDoProvider = useCallback(
    (provider: string) => (provider ? modelos.filter((m) => m.provider === provider) : modelos),
    [modelos],
  )

  const atualizar = useCallback((index: number, patch: Partial<EntradaEditavel>) => {
    setFilas((atual) => ({ ...atual, [tipo]: atual[tipo].map((e, i) => (i === index ? { ...e, ...patch } : e)) }))
  }, [tipo])

  const adicionar = useCallback(() => {
    setFilas((atual) => ({ ...atual, [tipo]: [...atual[tipo], { provider: "", model: "", enabled: true }] }))
  }, [tipo])

  const remover = useCallback((index: number) => {
    setFilas((atual) => ({ ...atual, [tipo]: atual[tipo].filter((_, i) => i !== index) }))
  }, [tipo])

  const mover = useCallback((index: number, direcao: -1 | 1) => {
    setFilas((atual) => {
      const alvo = index + direcao
      if (alvo < 0 || alvo >= atual[tipo].length) return atual
      const copia = [...atual[tipo]]
      const item = copia[index]
      if (!item) return atual
      copia.splice(index, 1)
      copia.splice(alvo, 0, item)
      return { ...atual, [tipo]: copia }
    })
  }, [tipo])

  const aplicar = useCallback(async () => {
    if (!api) return
    if (MODEL_TIPOS.some((t) => filas[t].length === 0)) {
      setError("Cada tipo de agente (DEV, ANALYST, MONITOR, POSTDEPLOY) precisa ter ao menos um modelo.")
      return
    }
    if (MODEL_TIPOS.some((t) => filas[t].some((e) => !e.provider.trim() || !e.model.trim()))) {
      setError("Todas as entradas precisam de provider e model preenchidos.")
      return
    }
    setBusy(true); setError(null); setNotice(null); setResultado(null)
    try {
      const body = Object.fromEntries(
        MODEL_TIPOS.map((t) => [t, filas[t].map((e, i) => ({ ordem: i + 1, provider: e.provider.trim(), model: e.model.trim(), enabled: e.enabled }))]),
      ) as unknown as GlobalModelSelection
      const resposta = await api.http.request<Propagacao>("PUT", "/gerenteagentes/model-selection/global", { auth: "access", body })
      if (resposta.configuracaoGlobal) setFilas(paraEditavel(resposta.configuracaoGlobal))
      setResultado(resposta)
      const total = resposta.resultadoPropagacao?.totalProjetos ?? resposta.projetosAplicados?.length ?? 0
      setNotice(`${resposta.mensagem ?? "Configuração global salva."} ${total} projeto(s) aplicado(s).`.trim())
      if (resposta.errosPorProjeto?.length) setError(`A propagação falhou em ${resposta.errosPorProjeto.length} projeto(s).`)
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao salvar configuração global") }
    finally { setBusy(false) }
  }, [api, filas])

  const entradas = filas[tipo]
  const podeAplicar = useMemo(
    () => !busy && MODEL_TIPOS.every((t) => filas[t].length > 0 && filas[t].every((e) => e.provider.trim() !== "" && e.model.trim() !== "")),
    [busy, filas],
  )

  if (loading) return <Box sx={{ display: "grid", placeItems: "center", minHeight: 200 }} data-testid="modelos-loading"><CircularProgress /></Box>

  return <Stack spacing={2} data-testid="configuracoes-modelos">
    <Box>
      <Typography variant="h6" fontWeight={700}>MODELOS</Typography>
      <Typography color="text.secondary">Configuração global da fila de modelos. Ao salvar, a alteração é propagada para todos os projetos. A edição individual de cada projeto continua disponível na tela do projeto.</Typography>
    </Box>
    {error && <Alert severity="error" data-testid="modelos-error">{error}</Alert>}
    {notice && <Alert severity="success" data-testid="modelos-success">{notice}</Alert>}

    <FormControl size="small" sx={{ minWidth: 320 }}>
      <InputLabel id="modelos-tipo-label">Tipo de agente</InputLabel>
      <Select
        labelId="modelos-tipo-label"
        label="Tipo de agente"
        value={tipo}
        onChange={(e) => setTipo(e.target.value as ModelSelectionTipo)}
        inputProps={{ "data-testid": "modelos-select-tipo", "aria-label": "tipo-agente" }}
      >
        {MODEL_TIPOS.map((t) => <MenuItem key={t} value={t} data-testid={`modelos-tipo-option-${t}`}>{TIPO_LABEL[t]}</MenuItem>)}
      </Select>
    </FormControl>

    {tipo === "POSTDEPLOY" && (
      <Alert severity="info" data-testid="postdeploy-providers-note">
        {NOTA_PROVEDORES_EXCLUSIVOS_POSTDEPLOY}
      </Alert>
    )}

    {modelos.length === 0 && (
      <Alert severity="info" data-testid="modelos-no-console">Console OpenClaw indisponível — usando apenas os valores já salvos.</Alert>
    )}

    <Paper variant="outlined" sx={{ p: 2 }} data-testid="modelos-entries-panel">
      <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1 }}>
        <Typography variant="h6">Modelos (1º = mais preferido)</Typography>
        <Button size="small" startIcon={<AddRounded />} onClick={adicionar} data-testid="modelos-btn-add">Adicionar modelo</Button>
      </Stack>

      {entradas.length === 0 && (
        <Alert severity="info" data-testid="modelos-empty">Nenhuma entrada. Clique em <b>Adicionar modelo</b> para montar a fila.</Alert>
      )}

      {entradas.map((entrada, i) => {
        const disponiveis = modelosDoProvider(entrada.provider)
        const providerLegado = !providers.includes(entrada.provider) ? entrada.provider : ""
        const modelLegado = !disponiveis.some((m) => m.id === entrada.model) ? entrada.model : ""
        return <Box
          key={i}
          data-testid={`modelos-entry-row-${i + 1}`}
          sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", sm: "auto 1fr 1.4fr auto auto auto auto" }, gap: 1.5, alignItems: "center", py: 1 }}
        >
          <Chip size="small" label={i + 1} color="primary" data-testid={`modelos-entry-order-${i + 1}`} />
          <FormControl size="small" sx={{ width: "100%" }}>
            <InputLabel id={`modelos-provider-label-${i + 1}`}>Provider</InputLabel>
            <Select
              labelId={`modelos-provider-label-${i + 1}`}
              label="Provider"
              value={entrada.provider}
              onChange={(e) => atualizar(i, { provider: e.target.value, model: "" })}
              inputProps={{ "data-testid": `modelos-entry-provider-${i + 1}`, "aria-label": `provider-${i + 1}` }}
            >
              {providerLegado && <MenuItem value={providerLegado}>{providerLegado} (legado)</MenuItem>}
              {providers.map((p) => <MenuItem key={p} value={p}>{p}</MenuItem>)}
            </Select>
          </FormControl>
          <FormControl size="small" sx={{ width: "100%" }}>
            <InputLabel id={`modelos-model-label-${i + 1}`}>Modelo</InputLabel>
            <Select
              labelId={`modelos-model-label-${i + 1}`}
              label="Modelo"
              value={entrada.model}
              onChange={(e) => atualizar(i, { model: e.target.value })}
              inputProps={{ "data-testid": `modelos-entry-model-${i + 1}`, "aria-label": `modelo-${i + 1}` }}
            >
              {modelLegado && <MenuItem value={modelLegado}>{modelLegado} (legado)</MenuItem>}
              {disponiveis.map((m) => <MenuItem key={m.id} value={m.id}>{m.name || m.id}</MenuItem>)}
            </Select>
          </FormControl>
          <Switch
            size="small"
            checked={entrada.enabled}
            onChange={(e) => atualizar(i, { enabled: e.target.checked })}
            inputProps={{ "aria-label": `enabled-${i + 1}` }}
          />
          <Button size="small" startIcon={<ArrowUpwardRounded />} disabled={i === 0} onClick={() => mover(i, -1)} data-testid={`modelos-entry-up-${i + 1}`}>Cima</Button>
          <Button size="small" startIcon={<ArrowDownwardRounded />} disabled={i === entradas.length - 1} onClick={() => mover(i, 1)} data-testid={`modelos-entry-down-${i + 1}`}>Baixo</Button>
          <Button size="small" color="error" startIcon={<DeleteRounded />} onClick={() => remover(i)} data-testid={`modelos-entry-remove-${i + 1}`}>Remover</Button>
        </Box>
      })}

      {entradas.length > 0 && <Divider sx={{ my: 2 }} />}
      <Stack direction="row" justifyContent="flex-end">
        <Button variant="contained" startIcon={<SaveRounded />} disabled={!podeAplicar} onClick={() => void aplicar()} data-testid="modelos-btn-apply">
          {busy ? "Aplicando..." : "Aplicar a todos os projetos"}
        </Button>
      </Stack>
    </Paper>

    {resultado && (
      <Paper variant="outlined" sx={{ p: 2 }} data-testid="modelos-propagation-result">
        <Typography variant="h6">Resultado da aplicação</Typography>
        <Typography data-testid="modelos-applied-count">{resultado.resultadoPropagacao?.totalProjetos ?? resultado.projetosAplicados?.length ?? 0} projeto(s) aplicado(s).</Typography>
        {resultado.projetosAplicados && resultado.projetosAplicados.length > 0 && (
          <Typography variant="body2" color="text.secondary">Projetos: {resultado.projetosAplicados.map((p) => p.projectKey).join(", ")}</Typography>
        )}
        {resultado.errosPorProjeto && resultado.errosPorProjeto.length > 0 && (
          <Stack spacing={0.5} sx={{ mt: 1 }} data-testid="modelos-project-errors">
            <Typography color="error" fontWeight={600}>Erros por projeto</Typography>
            {resultado.errosPorProjeto.map((item) => <Typography key={item.projectKey} variant="body2" color="error">{item.projectKey}: {item.error}</Typography>)}
          </Stack>
        )}
      </Paper>
    )}
  </Stack>
}

// ── PROVIDERS (limites de paralelismo por provider) ─────────────────────────

type ProviderLimite = {
  provider: string
  limiteExecucaoTotal: number | null
  limiteAnalises: number | null
  limiteDesenvolvimento: number | null
}

type ProviderLinhaEditavel = {
  provider: string
  limiteExecucaoTotal: string
  limiteAnalises: string
  limiteDesenvolvimento: string
}

const CAMPOS_LIMITE = ["limiteExecucaoTotal", "limiteAnalises", "limiteDesenvolvimento"] as const
type CampoLimite = (typeof CAMPOS_LIMITE)[number]

const CAMPO_LIMITE_LABEL: Record<CampoLimite, string> = {
  limiteExecucaoTotal: "Execuções paralelas (máx.)",
  limiteAnalises: "Análises paralelas (máx.)",
  limiteDesenvolvimento: "Desenvolvimentos paralelos (máx.)",
}

/** Id seguro para data-testid (nomes de provider podem conter pontos, barras etc.). */
function providerTestId(provider: string): string {
  return provider.replace(/[^a-zA-Z0-9_-]/g, "-")
}

function numeroParaRaw(valor: number | null | undefined): string {
  return valor === null || valor === undefined ? "" : String(valor)
}

function linhaParaEditavel(item: ProviderLimite): ProviderLinhaEditavel {
  return {
    provider: item.provider,
    limiteExecucaoTotal: numeroParaRaw(item.limiteExecucaoTotal),
    limiteAnalises: numeroParaRaw(item.limiteAnalises),
    limiteDesenvolvimento: numeroParaRaw(item.limiteDesenvolvimento),
  }
}

/** Converte o texto do campo para o envio: vazio = null (sem restrição); inválido = undefined. */
function limiteParaEnvio(raw: string): number | null | undefined {
  const texto = raw.trim()
  if (texto === "") return null
  const numero = Number(texto)
  if (!Number.isInteger(numero) || numero < 1 || numero > 100) return undefined
  return numero
}

function ProvidersLimitesPanel(): ReactNode {
  const api = useApi()
  const [linhas, setLinhas] = useState<ProviderLinhaEditavel[]>([])
  const [loading, setLoading] = useState(true)
  const [salvandoProvider, setSalvandoProvider] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const carregar = useCallback(async () => {
    if (!api) return
    setLoading(true); setError(null)
    try {
      const resposta = await api.http.request<ProviderLimite[]>("GET", "/gerenteagentes/providers-limites", { auth: "access" })
      setLinhas((resposta ?? []).map(linhaParaEditavel))
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao carregar limites por provider") }
    finally { setLoading(false) }
  }, [api])

  useEffect(() => { void carregar() }, [carregar])

  const atualizarCampo = useCallback((provider: string, campo: CampoLimite, raw: string) => {
    setLinhas((atual) => atual.map((l) => (l.provider === provider ? { ...l, [campo]: raw } : l)))
  }, [])

  const salvar = useCallback(async (provider: string) => {
    if (!api) return
    const linha = linhas.find((l) => l.provider === provider)
    if (!linha) return
    setError(null); setNotice(null)
    const valores = {} as Record<CampoLimite, number | null>
    for (const campo of CAMPOS_LIMITE) {
      const enviado = limiteParaEnvio(linha[campo])
      if (enviado === undefined) {
        setError(`Valor inválido para "${CAMPO_LIMITE_LABEL[campo]}" do provider ${provider}: use um inteiro entre 1 e 100, ou deixe vazio para sem restrição.`)
        return
      }
      valores[campo] = enviado
    }
    setSalvandoProvider(provider)
    try {
      const resposta = await api.http.request<ProviderLimite>("PUT", `/gerenteagentes/providers-limites/${encodeURIComponent(provider)}`, { auth: "access", body: valores })
      setLinhas((atual) => atual.map((l) => (l.provider === resposta.provider ? linhaParaEditavel(resposta) : l)))
      setNotice(`Limites do provider ${provider} salvos.`)
    } catch (e) { setError(e instanceof Error ? e.message : `Falha ao salvar limites do provider ${provider}`) }
    finally { setSalvandoProvider(null) }
  }, [api, linhas])

  if (loading) return <Box sx={{ display: "grid", placeItems: "center", minHeight: 200 }} data-testid="providers-loading"><CircularProgress /></Box>

  return <Stack spacing={2} data-testid="configuracoes-providers">
    <Box>
      <Typography variant="h6" fontWeight={700}>Providers</Typography>
      <Typography color="text.secondary">Limites máximos de paralelismo por provider. Vale sempre o menor limite entre as configurações gerais (total e por projeto) e o limite do provider; quando o limite que vale é o do provider, ele é absoluto entre todas as fases — por exemplo, com limite 1 o desenvolvimento não roda em paralelo com uma análise do mesmo provider. Campo vazio = sem restrição.</Typography>
    </Box>
    {error && <Alert severity="error" data-testid="providers-error">{error}</Alert>}
    {notice && <Alert severity="success" data-testid="providers-success">{notice}</Alert>}

    <Paper variant="outlined" sx={{ p: 2 }} data-testid="providers-rows-panel">
      {linhas.length === 0 ? (
        <Alert severity="info" data-testid="providers-empty">Nenhum provider disponível — verifique se o Console OpenClaw está acessível.</Alert>
      ) : (
        <Stack spacing={0}>
          {linhas.map((linha, i) => {
            const tid = providerTestId(linha.provider)
            return <Box key={linha.provider}>
              {i > 0 && <Divider sx={{ mt: 1 }} />}
              <Box data-testid={`providers-row-${tid}`} sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", md: "minmax(110px, 1fr) repeat(3, minmax(0, 1.4fr)) auto" }, gap: 1.5, alignItems: "center", py: 1 }}>
                <Typography fontWeight={600} data-testid={`providers-nome-${tid}`}>{linha.provider}</Typography>
                {CAMPOS_LIMITE.map((campo) => (
                  <TextField
                    key={campo}
                    size="small"
                    label={CAMPO_LIMITE_LABEL[campo]}
                    type="number"
                    value={linha[campo]}
                    onChange={(event) => atualizarCampo(linha.provider, campo, event.target.value)}
                    inputProps={{ min: 1, max: 100, step: 1, "data-testid": `providers-input-${campo}-${tid}`, "aria-label": `${CAMPO_LIMITE_LABEL[campo]} — ${linha.provider}` }}
                    disabled={salvandoProvider === linha.provider}
                    fullWidth
                  />
                ))}
                <Button
                  variant="contained"
                  size="small"
                  startIcon={<SaveRounded />}
                  disabled={salvandoProvider !== null}
                  onClick={() => void salvar(linha.provider)}
                  data-testid={`providers-btn-salvar-${tid}`}
                >
                  {salvandoProvider === linha.provider ? "Salvando..." : "Salvar"}
                </Button>
              </Box>
            </Box>
          })}
        </Stack>
      )}
    </Paper>
  </Stack>
}

// ── REVISÃO DE PLANO (flag por projeto — funcionalidade 9, task-p2-1403/2518) ─

type ProjetoOpcao = { id: number; nome: string; slug?: string | null }

type PlanReviewConfig = { projectKey: string; planReviewEnabled: boolean }

/**
 * Texto de ajuda fixado na decisão com o Alexandre (28/12/2026): o revisor usa
 * a cadeia de modelos configurada para o MONITOR no projeto — a escolha do
 * modelo é 100% do usuário na tela, sem hardcode nem filtragem em código.
 */
const TEXTO_AJUDA_REVISAO_PLANO =
  "Quando ligada, o plano do analista é revisado por um segundo modelo antes de " +
  "criar as subtarefas; o revisor usa a cadeia de modelos configurada para o " +
  "MONITOR neste projeto."

/**
 * Painel da flag `projeto_motor_config.plan_review_enabled` (migration 0161).
 * Persistência via GET/PUT /gerenteagentes/plan-review-config/:projectKey — o
 * Motor lê a flag uma vez por análise, sem cache: ligar/desligar vale para a
 * próxima análise, sem redeploy. Desligada (default), o fluxo segue idêntico
 * ao pré-funcionalidade: nenhuma query extra, nenhum estado novo, nenhuma
 * sessão de revisão.
 */
function PlanReviewProjetoPanel(): ReactNode {
  const api = useApi()
  const [projetos, setProjetos] = useState<ProjetoOpcao[]>([])
  const [slug, setSlug] = useState<string>("")
  const [estado, setEstado] = useState<PlanReviewConfig | null>(null)
  const [ligada, setLigada] = useState(false)
  const [loadingLista, setLoadingLista] = useState(true)
  const [carregandoFlag, setCarregandoFlag] = useState(false)
  const [salvando, setSalvando] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // Sequência das requisições de flag: respostas atrasadas de um projeto já
  // descartado não podem sobrescrever o estado do projeto selecionado.
  const seqRef = useRef(0)

  const carregarProjetos = useCallback(async () => {
    if (!api) return
    setLoadingLista(true); setError(null)
    try {
      // O CRUD da plataforma rejeita pageSize > 100 ("Paginação inválida"), então a
      // lista completa é acumulada página a página (100 por vez) até total ou página curta.
      const TAMANHO_PAGINA = 100
      const MAX_PAGINAS = 100 // trava de segurança contra resposta sem total que repita a mesma página
      const acumulados: ProjetoOpcao[] = []
      for (let pagina = 1; pagina <= MAX_PAGINAS; pagina++) {
        const resposta = await api.http.request<{ items?: ProjetoOpcao[]; total?: number } | ProjetoOpcao[]>(
          "GET", "/gerenteagentes/projetos_captados", { query: { page: pagina, pageSize: TAMANHO_PAGINA }, auth: "access" })
        const itens = Array.isArray(resposta) ? resposta : resposta?.items ?? []
        acumulados.push(...itens)
        // Resposta em array puro = endpoint sem paginação; a lista já veio completa.
        if (Array.isArray(resposta)) break
        const total = resposta?.total
        if (itens.length < TAMANHO_PAGINA) break
        if (typeof total === "number" && acumulados.length >= total) break
        if (itens.length === 0) break
      }
      setProjetos(acumulados.filter((p) => typeof p?.slug === "string" && p.slug.trim() !== ""))
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao carregar projetos") }
    finally { setLoadingLista(false) }
  }, [api])

  useEffect(() => { void carregarProjetos() }, [carregarProjetos])

  // Ao trocar o projeto, relê a flag persistida (GET da config — fonte do
  // critério "verificável por GET").
  const carregarFlag = useCallback(async (projectKey: string) => {
    if (!api || !projectKey) { setEstado(null); return }
    setCarregandoFlag(true); setError(null); setNotice(null)
    const reqId = ++seqRef.current
    try {
      const resposta = await api.http.request<PlanReviewConfig>("GET", `/gerenteagentes/plan-review-config/${encodeURIComponent(projectKey)}`, { auth: "access" })
      if (reqId !== seqRef.current) return
      setEstado(resposta)
      setLigada(resposta.planReviewEnabled === true)
    } catch (e) {
      if (reqId !== seqRef.current) return
      setEstado(null)
      setError(e instanceof Error ? e.message : `Falha ao carregar a flag de revisão de plano de '${projectKey}'`)
    } finally { if (reqId === seqRef.current) setCarregandoFlag(false) }
  }, [api])

  useEffect(() => { void carregarFlag(slug) }, [carregarFlag, slug])

  const salvar = useCallback(async () => {
    if (!api || !slug) return
    setSalvando(true); setError(null); setNotice(null)
    try {
      const resposta = await api.http.request<PlanReviewConfig>("PUT", `/gerenteagentes/plan-review-config/${encodeURIComponent(slug)}`, { auth: "access", body: { planReviewEnabled: ligada } })
      setEstado(resposta)
      setLigada(resposta.planReviewEnabled === true)
      setNotice(ligada
        ? "Revisão de plano ligada — vale para a próxima análise, sem redeploy."
        : "Revisão de plano desligada — as subtarefas voltam a ser materializadas direto.")
    } catch (e) { setError(e instanceof Error ? e.message : `Falha ao salvar a flag de revisão de plano de '${slug}'`) }
    finally { setSalvando(false) }
  }, [api, slug, ligada])

  const semAlteracao = estado !== null && estado.planReviewEnabled === ligada

  if (loadingLista) return <Box sx={{ display: "grid", placeItems: "center", minHeight: 200 }} data-testid="plan-review-loading"><CircularProgress /></Box>

  return <Stack spacing={2} data-testid="configuracoes-plan-review">
    <Box>
      <Typography variant="h6" fontWeight={700}>Revisão do plano do analista</Typography>
      <Typography color="text.secondary" data-testid="plan-review-ajuda">{TEXTO_AJUDA_REVISAO_PLANO}</Typography>
      <Typography variant="caption" color="text.secondary">Sem linha de configuração, o projeto nasce desligado (default da migration). A cadeia MONITOR do projeto é editada na tela de modelos do próprio projeto; nenhum modelo é fixado aqui.</Typography>
    </Box>
    {error && <Alert severity="error" data-testid="plan-review-error">{error}</Alert>}
    {notice && <Alert severity="success" data-testid="plan-review-success">{notice}</Alert>}

    <Paper variant="outlined" sx={{ p: 2 }} data-testid="plan-review-form">
      <Stack spacing={2}>
        <Autocomplete
          options={projetos}
          getOptionLabel={(p) => `${p.nome}${p.slug ? ` (${p.slug})` : ""}`}
          isOptionEqualToValue={(opt, val) => opt.slug === val.slug}
          value={projetos.find((p) => p.slug === slug) ?? null}
          onChange={(_e, novo) => setSlug(novo?.slug?.trim() ?? "")}
          disabled={salvando}
          size="small"
          data-testid="plan-review-projeto"
          renderInput={(params) => <TextField {...params} label="Projeto" placeholder="Selecione o projeto" fullWidth />}
        />
        <FormControlLabel
          disabled={!slug || carregandoFlag || salvando}
          control={
            <Switch
              data-testid="plan-review-switch"
              checked={ligada}
              onChange={(event) => setLigada(event.target.checked)}
              inputProps={{ "aria-label": "plan-review-enabled" }}
            />
          }
          label="Revisão do plano do analista"
        />
        {carregandoFlag && <Typography variant="body2" color="text.secondary" data-testid="plan-review-carregando">Carregando flag do projeto…</Typography>}
        {!carregandoFlag && estado && (
          <Typography variant="body2" color="text.secondary" data-testid="plan-review-estado">
            Estado persistido em <code>projeto_motor_config.plan_review_enabled</code>: {estado.planReviewEnabled ? "ligada (1)" : "desligada (0)"}
          </Typography>
        )}
        <Stack direction="row" justifyContent="flex-end">
          <Button
            variant="contained"
            startIcon={<SaveRounded />}
            disabled={!slug || carregandoFlag || salvando || semAlteracao}
            onClick={() => void salvar()}
            data-testid="plan-review-btn-salvar"
          >
            {salvando ? "Salvando..." : "Salvar"}
          </Button>
        </Stack>
      </Stack>
    </Paper>
  </Stack>
}

export default function ConfiguracoesScreen(): ReactNode {
  const api = useApi()
  const [aba, setAba] = useState<"parametros" | "modelos" | "providers" | "revisao-plano">("parametros")
  const [configuracoes, setConfiguracoes] = useState<Configuracao[]>([])
  const [valores, setValores] = useState<Record<string, number | string | boolean>>({})
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const carregar = useCallback(async () => {
    if (!api) return
    setLoading(true); setError(null)
    try {
      const resposta = await api.http.request<Configuracao[]>("GET", "/gerenteagentes/configuracoes", { auth: "access" })
      setConfiguracoes(resposta)
      setValores(Object.fromEntries(resposta.map((item) => [item.chave, item.valor])))
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao carregar configurações") }
    finally { setLoading(false) }
  }, [api])

  useEffect(() => { void carregar() }, [carregar])

  const atualizar = (config: Configuracao, raw: string | boolean) => {
    const valor = config.tipo === "number" ? (raw === "" ? "" : Number(raw)) : raw
    setValores((atual) => ({ ...atual, [config.chave]: valor }))
  }

  const salvar = async () => {
    if (!api) return
    setBusy(true); setError(null); setNotice(null)
    try {
      const invalidos = configuracoes.filter((item) => {
        const valor = valores[item.chave]
        if (item.tipo === "boolean") return typeof valor !== "boolean"
        if (item.tipo !== "number") return typeof valor !== "string"
        const bounds = limites(item.regraValidacao)
        const numero = Number(valor)
        return valor === "" || !Number.isInteger(numero) || !Number.isFinite(numero) || (bounds.min !== undefined && numero < bounds.min) || (bounds.max !== undefined && numero > bounds.max)
      })
      if (invalidos.length) throw new Error(`Há valores inválidos. Confira tipo e limites: ${invalidos.map((item) => item.chave).join(", ")}`)
      const resposta = await api.http.request<Configuracao[]>("PUT", "/gerenteagentes/configuracoes", { auth: "access", body: { valores } })
      setConfiguracoes(resposta); setValores(Object.fromEntries(resposta.map((item) => [item.chave, item.valor])))
      setNotice("Configurações salvas com sucesso.")
    } catch (e) { setError(e instanceof Error ? e.message : "Falha ao salvar configurações") }
    finally { setBusy(false) }
  }

  if (loading) return <Box sx={{ display: "grid", placeItems: "center", minHeight: 300 }} data-testid="configuracoes-loading"><CircularProgress /></Box>
  return <Stack spacing={2} data-testid="configuracoes-screen">
    <Box><Typography variant="h4" fontWeight={700}>Configurações</Typography><Typography color="text.secondary">Parâmetros operacionais usados pelo Motor, configuração global da fila de modelos, limites de paralelismo por provider e revisão de plano por projeto.</Typography></Box>
    <Tabs value={aba} onChange={(_e, valor: "parametros" | "modelos" | "providers" | "revisao-plano") => setAba(valor)} data-testid="configuracoes-tabs">
      <Tab value="parametros" label="Parâmetros" data-testid="aba-parametros" />
      <Tab value="modelos" label="MODELOS" data-testid="aba-modelos" />
      <Tab value="providers" label="Providers" data-testid="aba-providers" />
      <Tab value="revisao-plano" label="Revisão de plano" data-testid="aba-revisao-plano" />
    </Tabs>

    {aba === "modelos" && <GlobalModelSelectionPanel />}

    {aba === "providers" && <ProvidersLimitesPanel />}

    {aba === "revisao-plano" && <PlanReviewProjetoPanel />}

    {aba === "parametros" && <Stack spacing={2}>
      {error && <Alert severity="error" data-testid="configuracoes-error">{error}</Alert>}
      {notice && <Alert severity="success" data-testid="configuracoes-success">{notice}</Alert>}
      <Paper variant="outlined" sx={{ p: 2 }}><Stack spacing={2}>
        {configuracoes.map((config) => {
          const bounds = limites(config.regraValidacao)
          const value = valores[config.chave]
          const isTimezone = config.chave === "motor.timezone"
          return <Box key={config.chave} data-testid={`configuracao-${config.chave}`} sx={{ display: "grid", gap: 1, gridTemplateColumns: { xs: "1fr", md: "minmax(0, 1fr) 320px" }, alignItems: "center" }}>
            <Box><Typography fontWeight={600}>{config.chave}</Typography><Typography variant="body2" color="text.secondary">{config.descricao}</Typography><Typography variant="caption" color="text.secondary">Padrão: {String(config.valorPadrao)} · Regra: {config.regraValidacao}{unidade(config.chave) ? ` · Unidade: ${unidade(config.chave)}` : ""}</Typography></Box>
            {config.tipo === "boolean" ? <FormControlLabel control={<Switch data-testid={`config-input-${config.chave}`} checked={value === true} onChange={(event) => atualizar(config, event.target.checked)} disabled={!config.editavel || busy} />} label={value === true ? "Ativado" : "Desativado"} /> : isTimezone ? <Autocomplete data-testid={`config-input-${config.chave}`} options={getSupportedTimezones()} value={typeof value === "string" ? value : ""} onChange={(_event, newValue) => atualizar(config, newValue ?? "")} disabled={!config.editavel || busy} size="small" renderInput={(params) => <TextField {...params} label="Fuso horário" placeholder="Selecione um fuso IANA" fullWidth />} />
            : <TextField data-testid={`config-input-${config.chave}`} label="Valor atual" type={config.tipo === "number" ? "number" : "text"} value={value ?? ""} onChange={(event) => atualizar(config, event.target.value)} inputProps={{ min: bounds.min, max: bounds.max, step: config.tipo === "number" ? 1 : undefined }} disabled={!config.editavel || busy} fullWidth />}
          </Box>
        })}
        <Button variant="contained" startIcon={<SaveRounded />} onClick={() => void salvar()} disabled={busy || configuracoes.length === 0} data-testid="configuracoes-save">Salvar configurações</Button>
      </Stack></Paper>
    </Stack>}
  </Stack>
}
