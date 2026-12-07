import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { Alert, Box, Chip, CircularProgress, Paper, Stack, Table, TableBody, TableCell, TableHead, TableSortLabel, TableRow, Typography } from "@mui/material"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { formatarDuracaoModelo } from "../api/relatorios-medias-modelos"
import { ordenarItensMediasModelos, type ColunaOrdenavel, type DirecaoOrdenacao, type ItemRelatorio } from "./relatorios-modelos-sort"

export const componentId = "gerenteagentes-relatorios-modelos"

/** Relatório Médias Modelos: tempo médio de conclusão de subtarefas por modelo. */
export default function RelatoriosModelosScreen(): ReactNode {
  const api = useApi()
  const [itens, setItens] = useState<ItemRelatorio[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Ordenação client-side (subtarefa 2, 2026-12-07): estado inicial igual ao
  // que a API já entrega ordenado — modelo asc. Clique na mesma coluna alterna
  // asc/desc; clique em outra coluna reinicia para asc.
  const [coluna, setColuna] = useState<ColunaOrdenavel>("modelo")
  const [direcao, setDirecao] = useState<DirecaoOrdenacao>("asc")

  const alternarOrdenacao = useCallback((proxima: ColunaOrdenavel) => {
    if (proxima === coluna) {
      setDirecao(atual => (atual === "asc" ? "desc" : "asc"))
      return
    }
    setColuna(proxima)
    setDirecao("asc")
  }, [coluna])

  const itensOrdenados = useMemo(
    () => ordenarItensMediasModelos(itens, coluna, direcao),
    [itens, coluna, direcao],
  )

  const carregar = useCallback(() => {
    if (!api) return
    setLoading(true)
    setError(null)
    void api.http.request<{ itens: ItemRelatorio[] }>("GET", "/gerenteagentes/relatorios/medias-modelos", { auth: "access" })
      .then(result => setItens(result.itens ?? []))
      .catch(cause => { setError(cause instanceof Error ? cause.message : "Não foi possível carregar o relatório.") })
      .finally(() => { setLoading(false) })
  }, [api])

  useEffect(() => {
    carregar()
  }, [carregar])

  return <Stack spacing={2} data-testid="relatorios-modelos-screen">
    <Box>
      <Typography variant="h4" fontWeight={700}>Médias de Modelos</Typography>
      <Typography color="text.secondary">
        Tempo médio de conclusão de subtarefas por modelo, considerando apenas subtarefas
        concluídas nos últimos 2 meses (execuções com mais de 2x a média são tratadas como
        desvio grande e excluídas da média).
      </Typography>
    </Box>

    {error && <Alert severity="error">{error}</Alert>}

    {loading
      ? <Stack alignItems="center" sx={{ py: 4 }}><CircularProgress /></Stack>
      : itens.length === 0 && !error
        ? <Alert severity="info">Nenhum modelo com subtarefas concluídas ainda.</Alert>
        : <Paper variant="outlined">
          <Table size="small">
            <TableHead>
              <TableRow>
                {([
                  ["modelo", "Modelo"],
                  ["totalSubtarefas", "Subtarefas"],
                  ["media", "Tempo médio"],
                  ["temOutlier", "Desvio grande"],
                  ["maiorDesvio", "Maior desvio"],
                ] as Array<[ColunaOrdenavel, string]>).map(([chave, rotulo]) => (
                  <TableCell key={chave}>
                    <TableSortLabel
                      data-testid={`ordenar-${chave}`}
                      active={coluna === chave}
                      direction={coluna === chave ? direcao : "asc"}
                      onClick={() => alternarOrdenacao(chave)}
                    >
                      {rotulo}
                    </TableSortLabel>
                  </TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {itensOrdenados.map(item =>
                <TableRow key={item.modelo} hover>
                  <TableCell sx={{ fontFamily: "monospace" }}>{item.modelo}</TableCell>
                  <TableCell>{item.totalSubtarefas}</TableCell>
                  <TableCell>{formatarDuracaoModelo(item.media)}</TableCell>
                  <TableCell>
                    <Chip size="small" color={item.temOutlier ? "warning" : "default"} label={item.temOutlier ? "Sim" : "Não"} />
                  </TableCell>
                  <TableCell>{item.temOutlier ? formatarDuracaoModelo(item.maiorDesvio) : "0"}</TableCell>
                </TableRow>)}
            </TableBody>
          </Table>
        </Paper>}
  </Stack>
}
