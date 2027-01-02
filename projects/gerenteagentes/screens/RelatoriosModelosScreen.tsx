import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type ReactNode } from "react"
import { Alert, Box, Chip, CircularProgress, Paper, Stack, Table, TableBody, TableCell, TableHead, TableSortLabel, TableRow, TextField, Typography } from "@mui/material"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import { formatarDuracaoModelo } from "../api/relatorios-medias-modelos"
import { ordenarItensMediasModelos, type ColunaOrdenavel, type DirecaoOrdenacao, type ItemRelatorio } from "./relatorios-modelos-sort"

export const componentId = "gerenteagentes-relatorios-modelos"

/** Data local como YYYY-MM-DD (input date não tem fuso; new Date(y,m,d) é local). */
function dataLocalISO(diasAtras = 0): string {
  const agora = new Date()
  agora.setDate(agora.getDate() - diasAtras)
  const ano = String(agora.getFullYear())
  const mes = String(agora.getMonth() + 1).padStart(2, "0")
  const dia = String(agora.getDate()).padStart(2, "0")
  return `${ano}-${mes}-${dia}`
}

/** Valida formato YYYY-MM-DD e existência real da data (rejeita ex.: 2026-02-30). */
function ehDataValida(valor: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(valor)) return false
  const [ano, mes, dia] = valor.split("-").map(Number)
  const data = new Date(ano, mes - 1, dia)
  return data.getFullYear() === ano && data.getMonth() === mes - 1 && data.getDate() === dia
}

const DIAS_JANELA_DEFAULT = 30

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

  // Filtro de período (task-p2-1528): padrão últimos N dias ao abrir a tela.
  // Input limpo nunca dispara requisição — mantém sempre uma consulta válida.
  const [de, setDe] = useState<string>(() => dataLocalISO(DIAS_JANELA_DEFAULT))
  const [ate, setAte] = useState<string>(() => dataLocalISO())

  const alterarCampoData = useCallback((campo: "de" | "ate") => (evento: ChangeEvent<HTMLInputElement>) => {
    const valor = evento.target.value
    ;(campo === "de" ? setDe : setAte)(valor)
  }, [])

  const erroPeriodo = useMemo(() => {
    if (!ehDataValida(de) || !ehDataValida(ate)) {
      return "Preencha as datas inicial e final no formato válido."
    }
    if (ate < de) return "O intervalo é inválido: a Data final deve ser posterior ou igual à Data inicial."
    return null
  }, [de, ate])

  const carregar = useCallback(() => {
    if (!api) return
    setLoading(true)
    setError(null)
    void api.http.request<{ itens: ItemRelatorio[] }>("GET", `/gerenteagentes/relatorios/medias-modelos?de=${encodeURIComponent(de)}&ate=${encodeURIComponent(ate)}`, { auth: "access" })
      .then(result => setItens(result.itens ?? []))
      .catch(cause => { setError(cause instanceof Error ? cause.message : "Não foi possível carregar o relatório.") })
      .finally(() => { setLoading(false) })
  }, [api, de, ate, erroPeriodo])

  useEffect(() => {
    // Intervalo inválido (vazio/malformado/invertido): alerta amigável sem disparar requisição.
    if (erroPeriodo) {
      setItens([])
      setLoading(false)
      return
    }
    carregar()
  }, [carregar, erroPeriodo])

  return <Stack spacing={2} data-testid="relatorios-modelos-screen">
    <Box>
      <Typography variant="h4" fontWeight={700}>Médias de Modelos</Typography>
      <Typography color="text.secondary">
        Tempo médio de conclusão de subtarefas por modelo, considerando apenas subtarefas
        concluídas no período selecionado — padrão: últimos {DIAS_JANELA_DEFAULT} dias
        (execuções com mais de 2x a média são tratadas como desvio grande e excluídas da média).
      </Typography>
      <Stack direction="row" spacing={1.5} sx={{ mt: 1 }} flexWrap="wrap">
        <TextField
          data-testid="medias-filtro-de"
          label="Data inicial"
          type="date"
          size="small"
          value={de}
          onChange={alterarCampoData("de")}
          InputLabelProps={{ shrink: true }}
        />
        <TextField
          data-testid="medias-filtro-ate"
          label="Data final"
          type="date"
          size="small"
          value={ate}
          onChange={alterarCampoData("ate")}
          InputLabelProps={{ shrink: true }}
        />
      </Stack>
    </Box>

    {(erroPeriodo || error) && (
      <Alert severity="error" data-testid={erroPeriodo ? "medias-erro-periodo" : undefined}>{erroPeriodo ?? error}</Alert>
    )}

    {loading
      ? <Stack alignItems="center" sx={{ py: 4 }}><CircularProgress /></Stack>
      : itens.length === 0 && !error
        ? <Alert severity="info">Nenhuma subtarefa concluída no período selecionado.</Alert>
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
