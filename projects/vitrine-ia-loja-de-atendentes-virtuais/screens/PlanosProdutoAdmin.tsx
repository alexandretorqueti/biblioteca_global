/**
 * PlanosProdutoAdmin — tela custom de pricing single source of truth
 * (tarefa pricing-ssot, R3 — subtarefa 3).
 *
 * Duas seções, uma responsabilidade cada:
 * 1. **Planos internos (`core.planos_produto`)** — listagem e edição dos
 *    campos comerciais (slug, nome, preço em CENTAVOS, moeda, ciclo, cotas
 *    JSON com a convenção D1 `setupCentavos`, ativo) com criação e
 *    exclusão. Este é o ÚNICO caminho de escrita do catálogo (antes: SQL
 *    ad-hoc — causa raiz do incidente de 2026-11-29);
 * 2. **Planos da vitrine (`planos` do projeto)** — vínculo lógico
 *    `plano_produto_slug`: select com os planos internos ATIVOS (+
 *    "sem vínculo"); é o vínculo que determina o preço exibido no card
 *    público (R2) — mudar aqui muda o preço na vitrine (fonte única).
 *
 * Transporte: exclusivamente `PlanosProdutoAdminClient` (packages/api-client,
 * contratos Zod de packages/shared) via bundle autenticado do projeto
 * (`useApi`) — zero fetch direto na UI. Guardas da API (409 duplicidade /
 * referência ativa, 404 slug inexistente) aparecem como Alert com a mensagem
 * do servidor; a tela nunca inventa estado.
 *
 * Acessível apenas a perfil admin do projeto da vitrine (routes JWT +
 * ProjectScopeGuard + Roles('admin') no backend; item de menu com
 * `kind: "custom"` no config do projeto).
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  Divider,
  FormControl,
  FormControlLabel,
  InputLabel,
  MenuItem,
  Paper,
  Select,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from "@mui/material"
import DeleteOutlineRounded from "@mui/icons-material/DeleteOutlineRounded"
import SaveRounded from "@mui/icons-material/SaveRounded"
import AddRounded from "@mui/icons-material/AddRounded"
import { ApiClientError, PlanosProdutoAdminClient } from "@biblioteca-global/api-client"
import type {
  PlanoProduto,
  PlanoProdutoCiclo,
  PlanoVitrineAdmin,
} from "@biblioteca-global/shared"
import { useApi } from "../../../apps/web/src/hooks/useApi"

export const componentId = "vitrine-planos-produto-admin"

type Registro = Record<string, unknown>

/** Rascunho de edição de um plano interno (string nos inputs numéricos/JSON). */
interface RascunhoInterno {
  slug: string
  nome: string
  precoCentavos: string
  moeda: string
  ciclo: PlanoProdutoCiclo
  limitesTexto: string
  ativo: boolean
}

/** Rascunho do formulário de criação. */
interface RascunhoNovo extends RascunhoInterno {
  aberto: boolean
}

const RASCUNHO_NOVO_INICIAL: RascunhoNovo = {
  aberto: false,
  slug: "",
  nome: "",
  precoCentavos: "",
  moeda: "BRL",
  ciclo: "monthly",
  limitesTexto: "{}",
  ativo: true,
}

function planoParaRascunho(plano: PlanoProduto): RascunhoInterno {
  return {
    slug: plano.slug,
    nome: plano.nome,
    precoCentavos: String(plano.precoCentavos),
    moeda: plano.moeda,
    ciclo: plano.ciclo,
    limitesTexto: JSON.stringify(plano.limitesCotas, null, 2),
    ativo: plano.ativo,
  }
}

/** Centavos → "R$ 297,00" (exibição; a edição é sempre em centavos inteiros). */
function formatarBrl(centavos: number): string {
  return (centavos / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })
}

/** Mensagem legível de erro da API (ApiClientError preserva message do back). */
function mensagemErro(erro: unknown): string {
  if (erro instanceof ApiClientError) return erro.message
  if (erro instanceof Error) return erro.message
  return "Falha inesperada"
}

/** Extrai o JSON do textarea de cotas; null quando inválido (bloqueia salvar). */
function parseLimites(texto: string): Registro | null {
  try {
    const valor: unknown = JSON.parse(texto)
    return valor !== null && typeof valor === "object" && !Array.isArray(valor)
      ? (valor as Registro)
      : null
  } catch {
    return null
  }
}

export default function PlanosProdutoAdmin() {
  const bundle = useApi()
  const cliente = useMemo(
    () => (bundle ? new PlanosProdutoAdminClient(bundle.http) : undefined),
    [bundle],
  )

  const [internos, setInternos] = useState<PlanoProduto[] | null>(null)
  const [vitrine, setVitrine] = useState<PlanoVitrineAdmin[] | null>(null)
  const [rascunhos, setRascunhos] = useState<Record<number, RascunhoInterno>>({})
  const [selecoes, setSelecoes] = useState<Record<number, string>>({})
  const [novo, setNovo] = useState<RascunhoNovo>(RASCUNHO_NOVO_INICIAL)
  const [erro, setErro] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)
  const [carregando, setCarregando] = useState(true)
  const [salvandoId, setSalvandoId] = useState<number | null>(null)
  const [confirmarExclusao, setConfirmarExclusao] = useState<number | null>(null)

  const recarregar = useCallback(async () => {
    if (!cliente) return
    try {
      const [listaInternos, listaVitrine] = await Promise.all([
        cliente.listarPlanosProduto(),
        cliente.listarPlanosVitrine(),
      ])
      setInternos(listaInternos)
      setVitrine(listaVitrine)
      setRascunhos(Object.fromEntries(listaInternos.map((p) => [p.id, planoParaRascunho(p)])))
      setSelecoes(Object.fromEntries(listaVitrine.map((p) => [p.id, p.planoProdutoSlug ?? ""])))
      setErro(null)
    } catch (e) {
      setErro(mensagemErro(e))
    } finally {
      setCarregando(false)
    }
  }, [cliente])

  useEffect(() => {
    void recarregar()
  }, [recarregar])

  // ==========================================================================
  // Planos internos (core.planos_produto)
  // ==========================================================================

  const criarInterno = async () => {
    if (!cliente) return
    const limites = parseLimites(novo.limitesTexto || "{}")
    if (limites === null) {
      setErro("Cotas: JSON de objeto inválido — corrija antes de salvar")
      return
    }
    const preco = Number(novo.precoCentavos)
    if (!Number.isInteger(preco) || preco < 0) {
      setErro("Preço: inteiro ≥ 0 em centavos (ex.: 29700 = R$ 297,00)")
      return
    }
    setSalvandoId(null)
    setErro(null)
    try {
      const resposta = await cliente.criarPlanoProduto({
        slug: novo.slug.trim(),
        nome: novo.nome.trim(),
        precoCentavos: preco,
        moeda: novo.moeda.trim().toUpperCase(),
        ciclo: novo.ciclo,
        limitesCotas: limites,
        ativo: novo.ativo,
      })
      setOk(`Plano interno "${resposta.plano.slug}" criado`)
      setNovo(RASCUNHO_NOVO_INICIAL)
      await recarregar()
    } catch (e) {
      setErro(mensagemErro(e))
    }
  }

  const salvarInterno = async (plano: PlanoProduto) => {
    if (!cliente) return
    const rascunho = rascunhos[plano.id]
    if (!rascunho) return
    const limites = parseLimites(rascunho.limitesTexto || "{}")
    if (limites === null) {
      setErro(`Cotas do plano "${plano.slug}": JSON de objeto inválido`)
      return
    }
    const preco = Number(rascunho.precoCentavos)
    if (!Number.isInteger(preco) || preco < 0) {
      setErro(`Preço do plano "${plano.slug}": inteiro ≥ 0 em centavos`)
      return
    }
    setSalvandoId(plano.id)
    setErro(null)
    try {
      const corpo: Record<string, unknown> = {
        nome: rascunho.nome.trim(),
        precoCentavos: preco,
        moeda: rascunho.moeda.trim().toUpperCase(),
        ciclo: rascunho.ciclo,
        limitesCotas: limites,
        ativo: rascunho.ativo,
      }
      const slug = rascunho.slug.trim()
      if (slug !== plano.slug) corpo.slug = slug
      const resposta = await cliente.atualizarPlanoProduto(plano.id, corpo)
      setOk(`Plano interno "${resposta.plano.slug}" salvo`)
      await recarregar()
    } catch (e) {
      setErro(mensagemErro(e))
    } finally {
      setSalvandoId(null)
    }
  }

  const excluirInterno = async (plano: PlanoProduto) => {
    if (!cliente || confirmarExclusao !== plano.id) return
    setErro(null)
    try {
      const resposta = await cliente.removerPlanoProduto(plano.id)
      setOk(`Plano interno "${resposta.slug}" excluído`)
      setConfirmarExclusao(null)
      await recarregar()
    } catch (e) {
      setErro(mensagemErro(e))
      setConfirmarExclusao(null)
    }
  }

  // ==========================================================================
  // Vínculo dos planos da vitrine
  // ==========================================================================

  const salvarVinculo = async (plano: PlanoVitrineAdmin) => {
    if (!cliente) return
    const selecionado = selecoes[plano.id] ?? ""
    setSalvandoId(plano.id)
    setErro(null)
    try {
      const resposta = await cliente.atualizarVinculoPlano(plano.id, {
        planoProdutoSlug: selecionado === "" ? null : selecionado,
      })
      const precoAtual = resposta.plano.planoProdutoSlug
        ? internos?.find((p) => p.slug === resposta.plano.planoProdutoSlug && p.ativo)
        : undefined
      setOk(
        precoAtual
          ? `Vínculo de "${plano.nome}" salvo — preço na vitrine: ${formatarBrl(precoAtual.precoCentavos)}`
          : `Vínculo de "${plano.nome}" salvo`,
      )
      await recarregar()
    } catch (e) {
      setErro(mensagemErro(e))
    } finally {
      setSalvandoId(null)
    }
  }

  // ==========================================================================
  // Render
  // ==========================================================================

  if (!bundle || !cliente) {
    return (
      <Box data-testid="planos-produto-sem-sessao" p={2}>
        <Alert severity="info">
          Sessão necessária — abra esta tela pelo sistema da Vitrine IA autenticado.
        </Alert>
      </Box>
    )
  }

  const internosAtivos = (internos ?? []).filter((p) => p.ativo)
  const alterado = (plano: PlanoProduto): boolean => {
    const rascunho = rascunhos[plano.id]
    if (!rascunho) return false
    return (
      rascunho.slug !== plano.slug ||
      rascunho.nome !== plano.nome ||
      rascunho.precoCentavos !== String(plano.precoCentavos) ||
      rascunho.moeda !== plano.moeda ||
      rascunho.ciclo !== plano.ciclo ||
      rascunho.ativo !== plano.ativo ||
      JSON.stringify(parseLimites(rascunho.limitesTexto || "{}") ?? {}) !==
        JSON.stringify(plano.limitesCotas)
    )
  }

  return (
    <Stack spacing={2} data-testid="planos-produto-admin" sx={{ p: { xs: 1, md: 2 } }}>
      <Box>
        <Typography variant="h5">Preços — fonte única (core.planos_produto)</Typography>
        <Typography variant="body2" color="text.secondary">
          O preço exibido na vitrine e citado pela ISA vem SEMPRE dos planos internos abaixo.
          Preços em centavos (29700 = R$ 297,00). Cotas aceitam a chave `setupCentavos`
          (taxa de instalação — convenção D1).
        </Typography>
      </Box>

      {erro && <Alert severity="error" data-testid="alerta-erro">{erro}</Alert>}
      {ok && <Alert severity="success" data-testid="alerta-sucesso" onClose={() => setOk(null)}>{ok}</Alert>}

      {carregando ? (
        <CircularProgress data-testid="carregando" />
      ) : (
        <>
          {/* ==================== SEÇÃO 1 — planos internos ==================== */}
          <Paper sx={{ p: 2 }}>
            <Stack direction="row" alignItems="center" justifyContent="space-between" mb={1}>
              <Typography variant="h6">Planos internos (core.planos_produto)</Typography>
              <Button
                variant="outlined"
                startIcon={<AddRounded />}
                onClick={() => setNovo((n) => ({ ...n, aberto: !n.aberto }))}
                data-testid="btn-novo-plano"
              >
                Novo plano
              </Button>
            </Stack>

            {novo.aberto && (
              <Paper variant="outlined" sx={{ p: 2, mb: 2 }} data-testid="form-novo-plano">
                <Stack spacing={1.5}>
                  <Stack direction={{ xs: "column", md: "row" }} spacing={1.5}>
                    <TextField
                      label="Slug"
                      value={novo.slug}
                      onChange={(e) => setNovo((n) => ({ ...n, slug: e.target.value }))}
                      helperText="minúsculas, dígitos, - e _ (ex.: starter)"
                      sx={{ minWidth: 180 }}
                      data-testid="novo-slug"
                    />
                    <TextField
                      label="Nome"
                      value={novo.nome}
                      onChange={(e) => setNovo((n) => ({ ...n, nome: e.target.value }))}
                      sx={{ flexGrow: 1 }}
                      data-testid="novo-nome"
                    />
                    <TextField
                      label="Preço (centavos)"
                      value={novo.precoCentavos}
                      onChange={(e) => setNovo((n) => ({ ...n, precoCentavos: e.target.value }))}
                      sx={{ minWidth: 160 }}
                      data-testid="novo-preco"
                    />
                  </Stack>
                  <Stack direction={{ xs: "column", md: "row" }} spacing={1.5} alignItems="start">
                    <TextField
                      label="Moeda"
                      value={novo.moeda}
                      onChange={(e) => setNovo((n) => ({ ...n, moeda: e.target.value }))}
                      sx={{ width: 100 }}
                    />
                    <FormControl sx={{ width: 140 }}>
                      <InputLabel>Ciclo</InputLabel>
                      <Select
                        label="Ciclo"
                        value={novo.ciclo}
                        onChange={(e) => setNovo((n) => ({ ...n, ciclo: e.target.value as PlanoProdutoCiclo }))}
                      >
                        <MenuItem value="monthly">Mensal</MenuItem>
                        <MenuItem value="yearly">Anual</MenuItem>
                      </Select>
                    </FormControl>
                    <FormControlLabel
                      control={<Checkbox checked={novo.ativo} onChange={(e) => setNovo((n) => ({ ...n, ativo: e.target.checked }))} />}
                      label="Ativo"
                    />
                  </Stack>
                  <TextField
                    label="Cotas (JSON)"
                    multiline
                    minRows={2}
                    value={novo.limitesTexto}
                    onChange={(e) => setNovo((n) => ({ ...n, limitesTexto: e.target.value }))}
                    helperText='Ex.: {"conversasPorMes": 500, "setupCentavos": 150000}'
                  />
                  <Button
                    variant="contained"
                    onClick={() => void criarInterno()}
                    data-testid="btn-criar-plano"
                    sx={{ alignSelf: "flex-start" }}
                  >
                    Criar plano interno
                  </Button>
                </Stack>
              </Paper>
            )}

            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Slug</TableCell>
                  <TableCell>Nome</TableCell>
                  <TableCell align="right">Preço (centavos)</TableCell>
                  <TableCell>Moeda</TableCell>
                  <TableCell>Ciclo</TableCell>
                  <TableCell>Cotas (JSON)</TableCell>
                  <TableCell align="center">Ativo</TableCell>
                  <TableCell align="right">Ações</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {(internos ?? []).map((plano) => {
                  const rascunho = rascunhos[plano.id]
                  if (!rascunho) return null
                  const set = (patch: Partial<RascunhoInterno>) =>
                    setRascunhos((rs) => ({ ...rs, [plano.id]: { ...rs[plano.id]!, ...patch } }))
                  return (
                    <TableRow key={plano.id} data-testid={`plano-interno-${plano.slug}`}>
                      <TableCell>
                        <TextField
                          value={rascunho.slug}
                          onChange={(e) => set({ slug: e.target.value })}
                          size="small"
                          sx={{ width: 150 }}
                          data-testid={`campo-slug-${plano.id}`}
                        />
                      </TableCell>
                      <TableCell>
                        <TextField
                          value={rascunho.nome}
                          onChange={(e) => set({ nome: e.target.value })}
                          size="small"
                          sx={{ minWidth: 150 }}
                        />
                      </TableCell>
                      <TableCell align="right">
                        <TextField
                          value={rascunho.precoCentavos}
                          onChange={(e) => set({ precoCentavos: e.target.value })}
                          size="small"
                          sx={{ width: 120 }}
                          data-testid={`campo-preco-${plano.id}`}
                          helperText={formatarBrl(Number(rascunho.precoCentavos) || 0)}
                        />
                      </TableCell>
                      <TableCell>
                        <TextField
                          value={rascunho.moeda}
                          onChange={(e) => set({ moeda: e.target.value })}
                          size="small"
                          sx={{ width: 80 }}
                        />
                      </TableCell>
                      <TableCell>
                        <FormControl size="small" sx={{ minWidth: 110 }}>
                          <Select
                            value={rascunho.ciclo}
                            onChange={(e) => set({ ciclo: e.target.value as PlanoProdutoCiclo })}
                            data-testid={`campo-ciclo-${plano.id}`}
                          >
                            <MenuItem value="monthly">Mensal</MenuItem>
                            <MenuItem value="yearly">Anual</MenuItem>
                          </Select>
                        </FormControl>
                      </TableCell>
                      <TableCell>
                        <TextField
                          value={rascunho.limitesTexto}
                          onChange={(e) => set({ limitesTexto: e.target.value })}
                          size="small"
                          multiline
                          minRows={2}
                          sx={{ minWidth: 220, fontFamily: "monospace" }}
                          data-testid={`campo-cotas-${plano.id}`}
                        />
                      </TableCell>
                      <TableCell align="center">
                        <Checkbox
                          checked={rascunho.ativo}
                          onChange={(e) => set({ ativo: e.target.checked })}
                          data-testid={`campo-ativo-${plano.id}`}
                        />
                      </TableCell>
                      <TableCell align="right">
                        <Stack direction="row" spacing={1} justifyContent="flex-end">
                          <Button
                            variant={alterado(plano) ? "contained" : "text"}
                            size="small"
                            startIcon={<SaveRounded />}
                            disabled={!alterado(plano) || salvandoId === plano.id}
                            onClick={() => void salvarInterno(plano)}
                            data-testid={`btn-salvar-${plano.id}`}
                          >
                            Salvar
                          </Button>
                          {confirmarExclusao === plano.id ? (
                            <Button
                              color="error"
                              size="small"
                              variant="contained"
                              onClick={() => void excluirInterno(plano)}
                              data-testid={`btn-confirmar-exclusao-${plano.id}`}
                            >
                              Confirmar exclusão
                            </Button>
                          ) : (
                            <Button
                              color="error"
                              size="small"
                              startIcon={<DeleteOutlineRounded />}
                              onClick={() => setConfirmarExclusao(plano.id)}
                              data-testid={`btn-excluir-${plano.id}`}
                            >
                              Excluir
                            </Button>
                          )}
                        </Stack>
                      </TableCell>
                    </TableRow>
                  )
                })}
                {(internos ?? []).length === 0 && (
                  <TableRow data-testid="lista-interna-vazia">
                    <TableCell colSpan={8}>
                      <Typography color="text.secondary">
                        Nenhum plano interno — crie o primeiro com "Novo plano".
                      </Typography>
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Paper>

          <Divider />

          {/* ==================== SEÇÃO 2 — vínculo vitrine ==================== */}
          <Paper sx={{ p: 2 }}>
            <Typography variant="h6" mb={1}>
              Planos da vitrine — vínculo com o plano interno
            </Typography>
            <Typography variant="body2" color="text.secondary" mb={2}>
              O preço do card público vem do plano interno selecionado (somente ativos).
              "Sem vínculo" esconde o preço no card (nunca mostra preço desatualizado).
            </Typography>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Plano da vitrine</TableCell>
                  <TableCell>Tagline</TableCell>
                  <TableCell>Status</TableCell>
                  <TableCell>Plano interno</TableCell>
                  <TableCell align="right">Vínculo</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {(vitrine ?? []).map((plano) => {
                  const valor = selecoes[plano.id] ?? ""
                  const vinculado = internos?.find((p) => p.slug === plano.planoProdutoSlug)
                  return (
                    <TableRow key={plano.id} data-testid={`plano-vitrine-${plano.id}`}>
                      <TableCell>{plano.nome}</TableCell>
                      <TableCell>{plano.tagline ?? "—"}</TableCell>
                      <TableCell>
                        <Chip
                          size="small"
                          color={plano.ativo ? "success" : "default"}
                          label={plano.ativo ? "ativo" : "inativo"}
                        />
                      </TableCell>
                      <TableCell>
                        {plano.planoProdutoSlug === null ? (
                          <Chip size="small" color="warning" label="sem vínculo" data-testid={`vinculo-${plano.id}-nulo`} />
                        ) : (
                          <Typography variant="body2">
                            {plano.planoProdutoSlug}
                            {vinculado && vinculado.ativo
                              ? ` — ${formatarBrl(vinculado.precoCentavos)}`
                              : " — sem preço (interno inativo)"}
                          </Typography>
                        )}
                      </TableCell>
                      <TableCell align="right">
                        <Stack direction="row" spacing={1} justifyContent="flex-end" alignItems="center">
                          <FormControl size="small" sx={{ minWidth: 180 }}>
                            <Select
                              value={valor}
                              onChange={(e) => setSelecoes((s) => ({ ...s, [plano.id]: e.target.value }))}
                              displayEmpty
                              data-testid={`select-vinculo-${plano.id}`}
                            >
                              <MenuItem value="">— sem vínculo —</MenuItem>
                              {internosAtivos
                                .filter(
                                  (p) =>
                                    p.slug === valor ||
                                    !/sandbox|e2e/i.test(p.slug),
                                )
                                .map((p) => (
                                  <MenuItem key={p.id} value={p.slug}>
                                    {p.nome} ({p.slug}) — {formatarBrl(p.precoCentavos)}
                                  </MenuItem>
                                ))}
                            </Select>
                          </FormControl>
                          <Button
                            variant="contained"
                            size="small"
                            disabled={valor === (plano.planoProdutoSlug ?? "") || salvandoId === plano.id}
                            onClick={() => void salvarVinculo(plano)}
                            data-testid={`btn-salvar-vinculo-${plano.id}`}
                          >
                            Salvar vínculo
                          </Button>
                        </Stack>
                      </TableCell>
                    </TableRow>
                  )
                })}
                {(vitrine ?? []).length === 0 && (
                  <TableRow data-testid="lista-vitrine-vazia">
                    <TableCell colSpan={5}>
                      <Typography color="text.secondary">
                        Nenhum plano publicado na vitrine — cadastre em "Planos" (grupo Vitrine).
                      </Typography>
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Paper>
        </>
      )}
    </Stack>
  )
}
