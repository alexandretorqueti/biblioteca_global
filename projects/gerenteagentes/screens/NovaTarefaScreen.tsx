/**
 * NovaTarefaScreen — cria uma tarefa no projeto gerenteagentes.
 *
 * Usa fetch direto para o endpoint interno da plataforma.
 *
 * Agente e ambiente de execução (repoPath/buildCommand/unitTestCommand)
 * vivem em projetos_captados (migration 0003) — a tarefa herda do projeto.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react"
import {
  Stack,
  Typography,
  Paper,
} from "@mui/material"
import TarefaForm, { type TarefaFormValues, type TarefaFormTask } from "./TarefaForm"
import { AddTaskRounded } from "@mui/icons-material"
export const componentId = "gerenteagentes-nova-tarefa"

interface Projeto {
  id: number
  nome: string
}

function obterAccessToken(): string | null {
  if (typeof window === "undefined") return null

  try {
    return window.localStorage?.getItem("access_token") ?? null
  } catch {
    return null
  }
}

export default function NovaTarefaScreen(): ReactNode {
  const [projetos, setProjetos] = useState<Projeto[]>([])
  const [enviando, setEnviando] = useState(false)
  const [sucesso, setSucesso] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const [erroDependencias, setErroDependencias] = useState<string | null>(null)
  const [tarefas, setTarefas] = useState<TarefaFormTask[]>([])

  const carregarOpcoes = useCallback(async () => {
    const token = obterAccessToken()
    const headers: HeadersInit = token ? { Authorization: `Bearer ${token}` } : {}
    setErroDependencias(null)
    try {
      const projsRes = await fetch("/api/gerenteagentes/projetos_captados", { headers })
      if (!projsRes.ok) throw new Error(`Não foi possível carregar os projetos (HTTP ${projsRes.status}).`)
      const data = await projsRes.json()
      const projetosAtivos = (data.items ?? data).filter((p: Projeto & { ativo?: boolean }) => p.ativo !== false)
      setProjetos(projetosAtivos)
      const listas = await Promise.all(projetosAtivos.map(async (p: Projeto) => {
        const resposta = await fetch(`/api/gerenteagentes/tarefas-com-status?projetoId=${p.id}`, { headers })
        if (!resposta.ok) throw new Error(`Não foi possível carregar as tarefas do projeto ${p.nome} (HTTP ${resposta.status}).`)
        return resposta.json()
      }))
      setTarefas(listas.flat().map((t: TarefaFormTask) => ({ id: Number(t.id), titulo: t.titulo, projetoId: Number(t.projetoId), status: t.status, externalId: t.externalId, createdAt: t.createdAt })))
    } catch (e) {
      setErroDependencias(e instanceof Error ? `Não foi possível carregar as opções de dependência: ${e.message}` : "Não foi possível carregar as opções de dependência.")
    }
  }, [])

  useEffect(() => {
    carregarOpcoes()
  }, [carregarOpcoes])

  const enviar = useCallback(async (values: TarefaFormValues): Promise<boolean> => {
    setErro(null)
    setSucesso(false)
    setEnviando(true)

    try {
      const token = obterAccessToken()
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      }
      if (token) {
        headers.Authorization = `Bearer ${token}`
      }

      const response = await fetch("/api/gerenteagentes/tarefas", {
        method: "POST",
        headers,
        body: JSON.stringify({
          managedProjectId: Number(values.projetoId),
          titulo: values.titulo,
          descricao: values.descricao || null,
          tipo: values.tipo,
          dependsOnTaskIds: values.dependsOnTaskIds,
          urgente: values.urgente,
        }),
      })

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}))
        throw new Error(errorData.message || "Erro ao criar tarefa")
      }

      setSucesso(true)
      return true
    } catch (e) {
      setErro(e instanceof Error ? e.message : "Erro ao criar tarefa")
      return false
    } finally {
      setEnviando(false)
    }
  }, [])

  return (
    <Stack spacing={3} data-testid="nova-tarefa-screen">
      <Typography variant="h4" fontWeight={600}>
        Nova Tarefa
      </Typography>

      <Paper variant="outlined" sx={{ p: 3 }}>
        <Stack spacing={2}>
        <TarefaForm projetos={projetos} tarefas={tarefas} loading={enviando} error={erro} dependencyError={erroDependencias} success={sucesso ? "Tarefa criada com sucesso!" : null} onSubmit={enviar} />
        </Stack>
      </Paper>
    </Stack>
  )
}
