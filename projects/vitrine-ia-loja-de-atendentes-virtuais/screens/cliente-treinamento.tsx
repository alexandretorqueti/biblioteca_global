/**
 * ClienteTreinamento — tela custom «Treinamento» do ambiente administrativo
 * do CLIENTE da vitrine (tarefa "Ambiente Administrativo do Cliente",
 * subtarefa 5).
 *
 * O cliente alimenta o conhecimento da sua IA: texto livre OU upload de
 * arquivos .txt (whitelist — única extensão aceita). Cada envio vira item na
 * lista com status de sincronização ('pendente' → 'sincronizado'/'falha');
 * o botão «Sincronizar» (por item e em massa) dispara o retry agradado no
 * backend, que aguarda a recomposição e devolve a lista com o status final.
 * Após um envio bem-sucedido com itens pendentes, a própria tela executa a
 * sincronização para o status convergir na tela (critério: enviar texto →
 * item aparece 'sincronizado').
 *
 * Transporte: exclusivamente `VitrineClienteTreinamentoClient`
 * (packages/api-client — única camada HTTP, contratos Zod de shared) via
 * bundle autenticado do projeto (`useApi`) — zero fetch direto na UI, como
 * em `cliente-meus-dados.tsx`. `pedidoId`/e-mail jamais saem da tela: o
 * destinatário é o `sub` do token (resolvido server-side). O filtro de
 * extensão .txt é aplicado ANTES de qualquer requisição (defesa do usuário)
 * e a aceitação é confirmada pela resposta do servidor (rejeições 400/404
 * aparecem como Alert com a mensagem do backend — nunca dado inventado).
 *
 * Menu: grupo "Cliente" do config da vitrine com `roleFilter:
 * ["visualizador"]` — o perfil do cliente vinculado à compra.
 *
 * Seção «Imagem da sua IA» (tarefa "Melhorias no chat do atendente virtual",
 * subtarefa 6): `SeletorFotoIa` abaixo da tabela — presets, upload com limite
 * e recorte — falando com as rotas de identidade do MESMO api-client
 * (`obterIa`/`definirFoto`/`removerFoto`); alertas da seção usam o par
 * erro/sucesso já existente da tela.
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from "@mui/material"
import {
  ApiClientError,
  VitrineClienteTreinamentoClient,
} from "@biblioteca-global/api-client"
import {
  VITRINE_TEXTO_LIVRE_MAX_CHARS,
  type VitrineClienteTreinamentoItem,
  type VitrineTreinamentoStatusSync,
} from "@biblioteca-global/shared"
import { useApi } from "../../../apps/web/src/hooks/useApi"
import SeletorFotoIa from "./seletor-foto-ia"

export const componentId = "vitrine-cliente-treinamento"

/** Mensagem do filtro client-side — espelha a rejeição server-side (.txt only). */
const MENSAGEM_TXT_ONLY =
  "Tipo de arquivo não permitido. Aceito: TXT (texto puro, extensão .txt)."

/** Mensagem única de rejeição de upload (whitelist .txt). */
function mensagemErro(erro: unknown): string {
  if (erro instanceof ApiClientError) return erro.message
  if (erro instanceof Error) return erro.message
  return "Falha inesperada"
}

function ehArquivoTxt(nome: string): boolean {
  return /\.txt$/i.test(nome.trim())
}

const ROTULO_STATUS: Record<VitrineTreinamentoStatusSync, string> = {
  pendente: "Pendente",
  sincronizado: "Sincronizado",
  falha: "Falha",
}

const SEVERIDADE_STATUS: Record<
  VitrineTreinamentoStatusSync,
  "warning" | "success" | "error"
> = {
  pendente: "warning",
  sincronizado: "success",
  falha: "error",
}

function dataItem(createdAt: string): string {
  const data = new Date(createdAt)
  return Number.isNaN(data.getTime()) ? createdAt : data.toLocaleString("pt-BR")
}

function resumoConteudo(item: VitrineClienteTreinamentoItem): string {
  const texto = item.conteudo.replace(/\s+/g, " ").trim()
  return texto.length > 120 ? `${texto.slice(0, 120)}…` : texto
}

export default function ClienteTreinamento() {
  const bundle = useApi()
  const cliente = useMemo(
    () => (bundle ? new VitrineClienteTreinamentoClient(bundle.http) : undefined),
    [bundle],
  )

  const [itens, setItens] = useState<VitrineClienteTreinamentoItem[]>([])
  const [carregando, setCarregando] = useState(true)
  const [texto, setTexto] = useState("")
  const [enviandoTexto, setEnviandoTexto] = useState(false)
  const [enviandoUpload, setEnviandoUpload] = useState(false)
  const [sincronizando, setSincronizando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const [sucesso, setSucesso] = useState<string | null>(null)

  // Carga inicial: lista vem SEMPRE do self-service (sub do token no token).
  useEffect(() => {
    if (!cliente) {
      setCarregando(false)
      setErro("Sessão indisponível — faça login novamente")
      return
    }
    let vivo = true
    setCarregando(true)
    cliente
      .listar()
      .then((resultado) => {
        if (vivo) setItens(resultado.itens)
      })
      .catch((falha: unknown) => {
        if (vivo) setErro(mensagemErro(falha))
      })
      .finally(() => {
        if (vivo) setCarregando(false)
      })
    return () => {
      vivo = false
    }
  }, [cliente])

  /**
   * Retry agradado (POST /sincronizar): o backend aguarda a recomposição e
   * devolve a lista com o status efetivo. `itemId` só identifica a origem do
   * clique (per-item e em massa convergem pela mesma recomposição idempotente
   * do backend).
   */
  const sincronizar = useCallback(
    async (itemId?: number): Promise<VitrineClienteTreinamentoItem[] | null> => {
      if (!cliente) return null
      setSincronizando(true)
      setErro(null)
      try {
        const resultado = await cliente.sincronizar()
        setItens(resultado.itens)
        const restante = resultado.itens.filter((i) =>
          itemId === undefined || i.id === itemId ? i.statusSync !== "sincronizado" : false,
        ).length
        setSucesso(
          restante === 0
            ? "Treinamentos sincronizados com o agente."
            : "Sincronização concluída com pendências — verifique o status dos itens.",
        )
        return resultado.itens
      } catch (falha: unknown) {
        setErro(mensagemErro(falha))
        return null
      } finally {
        setSincronizando(false)
      }
    },
    [cliente],
  )

  /** Pós-envio: se a resposta confirmar itens pendentes, sincroniza na hora. */
  const posEnvio = useCallback(
    async (lista: VitrineClienteTreinamentoItem[]): Promise<void> => {
      setItens(lista)
      if (lista.some((i) => i.statusSync === "pendente")) {
        await sincronizar()
        return
      }
      setSucesso("Treinamento enviado e sincronizado com o agente.")
    },
    [sincronizar],
  )

  const enviarTexto = useCallback(async (): Promise<void> => {
    if (!cliente) return
    const conteudo = texto.trim()
    if (!conteudo) return
    setEnviandoTexto(true)
    setErro(null)
    setSucesso(null)
    try {
      const resultado = await cliente.criarTexto(conteudo)
      setTexto("")
      await posEnvio(resultado.itens)
    } catch (falha: unknown) {
      setErro(mensagemErro(falha))
    } finally {
      setEnviandoTexto(false)
    }
  }, [cliente, posEnvio, texto])

  const enviarArquivo = useCallback(
    async (arquivo: File): Promise<void> => {
      if (!cliente) return
      // Filtro client-side da whitelist: .pdf/.docx/nada disso sai do browser.
      if (!ehArquivoTxt(arquivo.name)) {
        setErro(MENSAGEM_TXT_ONLY)
        return
      }
      setEnviandoUpload(true)
      setErro(null)
      setSucesso(null)
      try {
        // A resposta do servidor É a confirmação (validada pelo zod do
        // api-client) — a tela adota a lista devolvida, não um estado local.
        const resultado = await cliente.criarUpload(arquivo)
        await posEnvio(resultado.itens)
      } catch (falha: unknown) {
        setErro(mensagemErro(falha))
      } finally {
        setEnviandoUpload(false)
      }
    },
    [cliente, posEnvio],
  )

  const ocupado = enviandoTexto || enviandoUpload || sincronizando

  // Alertas compartilhados com a seção de imagem (padrão da própria tela).
  const notificarErro = useCallback(
    (mensagem: string) => {
      setSucesso(null)
      setErro(mensagem)
    },
    [],
  )
  const notificarSucesso = useCallback(
    (mensagem: string) => {
      setErro(null)
      setSucesso(mensagem)
    },
    [],
  )

  return (
    <Stack spacing={2} sx={{ maxWidth: 960 }}>
      <Box>
        <Typography variant="h6" fontWeight={800}>
          Treinamento
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Acrescente informações que a sua IA deve conhecer. Envie texto ou
          arquivos .txt — os itens sincronizados alimentam o agente do seu
          pedido.
        </Typography>
      </Box>

      {erro && <Alert severity="error">{erro}</Alert>}
      {sucesso && !erro && <Alert severity="success">{sucesso}</Alert>}

      <Stack spacing={1.5}>
        <TextField
          label="Novo treinamento (texto)"
          multiline
          minRows={4}
          value={texto}
          onChange={(event) => setTexto(event.target.value)}
          maxLength={VITRINE_TEXTO_LIVRE_MAX_CHARS}
          helperText={`Máximo de ${VITRINE_TEXTO_LIVRE_MAX_CHARS} caracteres.`}
          disabled={ocupado || !cliente}
          fullWidth
        />
        <Stack direction="row" spacing={1} alignItems="center">
          <Button
            variant="contained"
            onClick={() => void enviarTexto()}
            disabled={ocupado || !cliente || texto.trim() === ""}
          >
            Enviar texto
          </Button>
          <Button
            variant="outlined"
            component="label"
            disabled={ocupado || !cliente}
          >
            Anexar .txt
            <input
              type="file"
              accept=".txt,text/plain"
              data-testid="input-upload-txt"
              hidden
              onChange={(event) => {
                const arquivo = event.target.files?.[0]
                event.target.value = ""
                if (arquivo) void enviarArquivo(arquivo)
              }}
            />
          </Button>
          {enviandoUpload && <CircularProgress size={20} />}
          <Box sx={{ flex: 1 }} />
          <Button
            variant="text"
            onClick={() => void sincronizar()}
            disabled={ocupado || !cliente || itens.length === 0}
          >
            Sincronizar todos
          </Button>
        </Stack>
      </Stack>

      {carregando ? (
        <Stack direction="row" spacing={1.5} alignItems="center">
          <CircularProgress size={22} />
          <Typography variant="body2">Carregando seus treinamentos...</Typography>
        </Stack>
      ) : (
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>Tipo</TableCell>
              <TableCell>Conteúdo</TableCell>
              <TableCell>Arquivo</TableCell>
              <TableCell>Enviado em</TableCell>
              <TableCell>Status</TableCell>
              <TableCell align="right">Ações</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {itens.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6}>
                  <Typography variant="body2" color="text.secondary">
                    Nenhum treinamento enviado ainda.
                  </Typography>
                </TableCell>
              </TableRow>
            ) : (
              itens.map((item) => (
                <TableRow key={item.id} data-testid={`treinamento-item-${item.id}`}>
                  <TableCell>
                    {item.tipoConteudo === "txt" ? "Arquivo .txt" : "Texto"}
                  </TableCell>
                  <TableCell sx={{ maxWidth: 320 }}>{resumoConteudo(item)}</TableCell>
                  <TableCell>{item.nomeOriginal ?? "—"}</TableCell>
                  <TableCell>{dataItem(item.createdAt)}</TableCell>
                  <TableCell>
                    <Chip
                      size="small"
                      label={ROTULO_STATUS[item.statusSync]}
                      color={SEVERIDADE_STATUS[item.statusSync]}
                    />
                  </TableCell>
                  <TableCell align="right">
                    <Button
                      size="small"
                      onClick={() => void sincronizar(item.id)}
                      disabled={ocupado || !cliente}
                    >
                      Sincronizar
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      )}

      <SeletorFotoIa
        cliente={cliente}
        desabilitado={ocupado}
        onErro={notificarErro}
        onSucesso={notificarSucesso}
      />
    </Stack>
  )
}
