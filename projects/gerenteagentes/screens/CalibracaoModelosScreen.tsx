import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { Alert, Box, Button, CircularProgress, Paper, Stack, Table, TableBody, TableCell, TableHead, TableRow, Typography } from "@mui/material"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { formatarFaixaLabel, formatarPercent, type CalibracaoItem } from "../api/calibracao-modelos"

export const componentId = "gerenteagentes-calibracao-modelos"

/**
 * Ordenação da tela: modelo ascendente e, dentro do modelo, faixa de confiança
 * decrescente (90–100 no topo; faixa NULL — confidence não declarada — por último).
 * A API entrega `model asc, faixa asc` (SQL canônica §4); o inverte aqui é só
 * exibição, sem refetch.
 */
function ordenarCalibracao(itens: readonly CalibracaoItem[]): CalibracaoItem[] {
  return [...itens].sort((a, b) => {
    const porModelo = a.modelo.localeCompare(b.modelo)
    if (porModelo !== 0) return porModelo
    const faixaA = a.faixa ?? Number.NEGATIVE_INFINITY
    const faixaB = b.faixa ?? Number.NEGATIVE_INFINITY
    return faixaB - faixaA
  })
}

/**
 * Relatório Calibração V8 (Tarefa 11, docs/REVISAO-ANALISTA-SUBTAREFAS.md §4):
 * "quando o modelo X disse 90%+, quantas vezes tinha razão?". Agrupa
 * `motor_subtask_reviews` por modelo e faixa de dezena de confiança declarada,
 * exibindo taxa de sobrevivência pós-merge e taxa de citações válidas.
 *
 * v1 é apenas exposição (somente leitura + recarregar): nenhuma política
 * automática usa estes números ainda — reordenar cadeia ANALYST por precisão
 * medida é futuro (§9 do desenho).
 */
export default function CalibracaoModelosScreen(): ReactNode {
  const api = useApi()
  const [itens, setItens] = useState<CalibracaoItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const carregar = useCallback(() => {
    if (!api) return
    setLoading(true)
    setError(null)
    void api.http.request<{ itens: CalibracaoItem[] }>("GET", "/gerenteagentes/relatorios/calibracao-modelos", { auth: "access" })
      .then(result => setItens(result.itens ?? []))
      .catch(cause => { setError(cause instanceof Error ? cause.message : "Não foi possível carregar a calibração.") })
      .finally(() => { setLoading(false) })
  }, [api])

  useEffect(() => {
    carregar()
  }, [carregar])

  const itensOrdenados = useMemo(() => ordenarCalibracao(itens), [itens])

  return <Stack spacing={2} data-testid="calibracao-modelos-screen">
    <Box>
      <Typography variant="h4" fontWeight={700}>Calibração de Modelos</Typography>
      <Typography color="text.secondary">
        Quando o modelo X disse 90%+, quantas vezes tinha razão? Cada linha compara a
        confiança declarada pelo analista (faixa de dezena) com o resultado reconciliado:
        taxa de sobrevivência pós-merge e taxa de citações válidas. Somente leitura — v1
        expõe os números e nenhuma política automática os consome ainda.
      </Typography>
    </Box>

    <Box>
      <Button
        variant="outlined"
        size="small"
        onClick={carregar}
        disabled={loading}
        data-testid="recarregar-calibracao"
      >
        Recarregar
      </Button>
    </Box>

    {error && <Alert severity="error">{error}</Alert>}

    {loading
      ? <Stack alignItems="center" sx={{ py: 4 }}><CircularProgress /></Stack>
      : error
        ? null
        : itens.length === 0
        ? <Alert severity="info">Ainda não há outcomes reconciliados — a calibração aparece quando T10 registra outcomes</Alert>
        : <Paper variant="outlined">
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Modelo</TableCell>
                <TableCell>Faixa de confiança</TableCell>
                <TableCell align="right">Total</TableCell>
                <TableCell align="right">Taxa de sobrevivência</TableCell>
                <TableCell align="right">Taxa de citações válidas</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {itensOrdenados.map(item =>
                <TableRow key={`${item.modelo}::${item.faixa ?? "null"}`} hover>
                  <TableCell sx={{ fontFamily: "monospace" }}>{item.modelo}</TableCell>
                  <TableCell>{item.faixaLabel || formatarFaixaLabel(item.faixa)}</TableCell>
                  <TableCell align="right">{item.total}</TableCell>
                  <TableCell align="right">{formatarPercent(item.taxaSobrevivencia)}</TableCell>
                  <TableCell align="right">{formatarPercent(item.taxaCitacoesValidas)}</TableCell>
                </TableRow>)}
            </TableBody>
          </Table>
        </Paper>}
  </Stack>
}
