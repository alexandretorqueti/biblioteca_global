/**
 * SeletorFotoIa — seção «Imagem da sua IA» da tela «Treinamento» do cliente
 * (tarefa "Melhorias no chat do atendente virtual", subtarefa 6).
 *
 * Comportamento:
 * - preview atual vem de `cliente.obterIa()` (GET /vitrine/cliente/treinamentos/ia);
 * - ~6 presets de robozinhos (SVGs data URL embutidos em `presets-foto-ia.ts`,
 *   sem dependência nova e sem fetch externo) selecionáveis com destaque visual;
 *   ao salvar, o preset é rasterizado em canvas nativo (512×512) e enviado como
 *   bitmap — a whitelist do backend (PNG/JPEG/WEBP) nunca vê SVG;
 * - upload próprio com `accept="image/png,image/jpeg,image/webp"`, validação
 *   client-side de formato e de tamanho do arquivo cru (≤ 5 MB, mensagem
 *   objetiva de bloqueio ANTES de qualquer requisição);
 * - modal de recorte pós-upload: seleção quadrada arrastável (corpo) e
 *   redimensionável (alças nos cantos) via Pointer Events, mapeada por escala
 *   para pixels da imagem fonte; exportação 512×512 via
 *   `canvas.toDataURL("image/webp")` (fallback `image/png`) reamostrada em
 *   tamanhos sucessivos até caber em `VITRINE_FOTO_IA_MAX_BYTES` (2 MB);
 * - salvar via `cliente.definirFoto(blob)` e remover via `cliente.removerFoto()`
 *   — a identidade exibida é sempre a resposta validada do servidor.
 *
 * Transporte: exclusivamente o api-client injetado pela tela (`cliente`);
 * zero fetch/HTTP aqui. Loading/erro/sucesso seguem o padrão da própria tela:
 * os Alerts vivem em `cliente-treinamento.tsx` e recebem as mensagens por
 * `onErro`/`onSucesso` (mesma fonte canônica `mensagemErro`).
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react"
import {
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  Typography,
} from "@mui/material"
import { ApiClientError, type VitrineClienteTreinamentoClient } from "@biblioteca-global/api-client"
import { VITRINE_FOTO_IA_MAX_BYTES, VITRINE_FOTO_IA_MIMES } from "@biblioteca-global/shared"
import { PRESETS_FOTO_IA, presetFotoIa } from "./presets-foto-ia"

/** Teto do arquivo CRU no upload (o recorte final tem teto próprio de 2 MB). */
const LIMITE_UPLOAD_BYTES = 5 * 1024 * 1024

/** Lado máximo do recorte exportado (pixels) e a escada de reamostragem. */
const LADO_EXPORT_MAX = 512
const LADOS_EXPORT = [512, 448, 384, 320, 256, 192, 128] as const

/** Lado mínimo da seleção, em pixels da imagem fonte. */
const LADO_MINIMO_SELECAO = 32

/** Lado máximo da pré-visualização do recorte, em pixels de tela. */
const LADO_MAX_VISUALIZACAO = 320

const EXTENSAO_FOTO_REGEX = /\.(png|jpe?g|webp)$/i

const MENSAGEM_FORMATO =
  "Formato de imagem não permitido. Aceito: PNG, JPEG ou WEBP."

const MENSAGEM_DECODIFICACAO =
  "Não foi possível abrir essa imagem — verifique se o arquivo é uma imagem válida."

function mensagemLimite(bytes: number): string {
  const mb = (bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")
  return `Imagem muito grande (${mb} MB). O limite para upload é 5 MB — redimensione o arquivo e tente de novo.`
}

function mensagemErro(erro: unknown): string {
  if (erro instanceof ApiClientError) return erro.message
  if (erro instanceof Error) return erro.message
  return "Falha inesperada"
}

function clamp(valor: number, min: number, max: number): number {
  return Math.min(Math.max(valor, min), Math.max(min, max))
}

/** Cliente mínimo que a seção usa — três rotas de identidade do api-client. */
export type ClienteFotoIa = Pick<
  VitrineClienteTreinamentoClient,
  "obterIa" | "definirFoto" | "removerFoto"
>

interface Selecao {
  x: number
  y: number
  lado: number
}

interface EstadoCrop {
  /** Object URL da imagem (também usada no <img> do modal). */
  url: string
  img: HTMLImageElement
  largura: number
  altura: number
  escala: number
  selecao: Selecao
}

type ModoArrasto = "mover" | "nw" | "ne" | "sw" | "se"

interface Arrasto {
  modo: ModoArrasto
  iniX: number
  iniY: number
  sel: Selecao
}

/** Carrega uma imagem (object URL ou data URL) resolvendo após decodificar. */
function carregarImagem(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(MENSAGEM_DECODIFICACAO))
    img.src = src
  })
}

/** Converte data URL base64 em Blob com o MIME declarado (atob nativo). */
function dataUrlParaBlob(dataUrl: string, mime: string): Blob {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1)
  const binario = atob(base64)
  const bytes = new Uint8Array(binario.length)
  for (let i = 0; i < binario.length; i += 1) bytes[i] = binario.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

/**
 * Recorte quadrado → blob quadrado: desenha a seleção no canvas com o lado
 * pedido e codifica WEBP (fallback PNG quando o navegador recusa). Retorna
 * `null` quando a codificação WEBP pedida não veio como WEBP nem a fallback.
 */
function recortarParaBlob(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  selecao: Selecao,
  lado: number,
): Blob | null {
  canvas.width = lado
  canvas.height = lado
  ctx.drawImage(img, selecao.x, selecao.y, selecao.lado, selecao.lado, 0, 0, lado, lado)
  let mime = "image/webp"
  let dataUrl = canvas.toDataURL("image/webp")
  if (!dataUrl.startsWith("data:image/webp")) {
    mime = "image/png"
    dataUrl = canvas.toDataURL("image/png")
  }
  if (!dataUrl.startsWith("data:image/")) return null
  return dataUrlParaBlob(dataUrl, mime)
}

/**
 * Recorta e reamostra até caber em 2 MB: começa em 512×512 e desce pela escada
 * de LADOS_EXPORT. Lança erro objetivo quando nem o menor lado cabe.
 */
function exportarRecorte(img: HTMLImageElement, selecao: Selecao): Blob {
  const canvas = document.createElement("canvas")
  const ctx = canvas.getContext("2d")
  if (!ctx) {
    throw new Error(
      "Este navegador não conseguiu processar a imagem (canvas indisponível).",
    )
  }
  for (const lado of LADOS_EXPORT) {
    const blob = recortarParaBlob(canvas, ctx, img, selecao, lado)
    if (blob && blob.size <= VITRINE_FOTO_IA_MAX_BYTES) return blob
  }
  throw new Error(
    "A imagem recortada excedeu 2 MB mesmo após o reamostramento — selecione uma área menor.",
  )
}

function selecaoCentral(nw: number, nh: number): Selecao {
  const lado = Math.min(nw, nh)
  return { x: (nw - lado) / 2, y: (nh - lado) / 2, lado }
}

/** Nova seleção quadrada (px da fonte) a partir do gesto de arrasto. */
function calcularSelecao(
  arrasto: Arrasto,
  px: number,
  py: number,
  dx: number,
  dy: number,
  crop: EstadoCrop,
): Selecao {
  const { sel, modo } = arrasto
  if (modo === "mover") {
    return {
      x: clamp(sel.x + dx, 0, crop.largura - sel.lado),
      y: clamp(sel.y + dy, 0, crop.altura - sel.lado),
      lado: sel.lado,
    }
  }
  const min = LADO_MINIMO_SELECAO
  if (modo === "se") {
    const lado = clamp(Math.min(px - sel.x, py - sel.y), min, Math.min(crop.largura - sel.x, crop.altura - sel.y))
    return { x: sel.x, y: sel.y, lado }
  }
  if (modo === "nw") {
    const bx = sel.x + sel.lado
    const by = sel.y + sel.lado
    const lado = clamp(Math.min(bx - px, by - py), min, Math.min(bx, by))
    return { x: bx - lado, y: by - lado, lado }
  }
  if (modo === "ne") {
    const by = sel.y + sel.lado
    const lado = clamp(Math.min(px - sel.x, by - py), min, Math.min(crop.largura - sel.x, by))
    return { x: sel.x, y: by - lado, lado }
  }
  // "sw": canto inferior esquerdo — ancora a direita (bx) e o topo (sel.y).
  const bx = sel.x + sel.lado
  const lado = clamp(Math.min(bx - px, py - sel.y), min, Math.min(bx, crop.altura - sel.y))
  return { x: bx - lado, y: sel.y, lado }
}

interface EstiloAlca {
  left?: number
  top?: number
  right?: number
  bottom?: number
  cursor: string
}

const POSICAO_ALCA: Record<Exclude<ModoArrasto, "mover">, EstiloAlca> = {
  nw: { left: -9, top: -9, cursor: "nwse-resize" },
  ne: { right: -9, top: -9, cursor: "nesw-resize" },
  sw: { left: -9, bottom: -9, cursor: "nesw-resize" },
  se: { right: -9, bottom: -9, cursor: "nwse-resize" },
}

interface SeletorFotoIaProps {
  /** Cliente de identidade do treinamento (undefined sem sessão/bundle). */
  cliente: ClienteFotoIa | undefined
  /** Tela ocupada (envios/sincronização em curso) — desabilita ações. */
  desabilitado?: boolean
  onErro: (mensagem: string) => void
  onSucesso: (mensagem: string) => void
}

export default function SeletorFotoIa({
  cliente,
  desabilitado = false,
  onErro,
  onSucesso,
}: SeletorFotoIaProps) {
  const [fotoAtual, setFotoAtual] = useState<string | null>(null)
  const [carregando, setCarregando] = useState(true)
  const [presetId, setPresetId] = useState<string | null>(null)
  const [processando, setProcessando] = useState(false)
  const [crop, setCrop] = useState<EstadoCrop | null>(null)

  const areaRef = useRef<HTMLDivElement | null>(null)
  const arrastoRef = useRef<Arrasto | null>(null)
  const cropUrlRef = useRef<string | null>(null)

  // Preview inicial: identidade vém do GET ia (persiste ao recarregar a tela).
  useEffect(() => {
    if (!cliente) {
      setCarregando(false)
      return
    }
    let vivo = true
    setCarregando(true)
    cliente
      .obterIa()
      .then((ia) => {
        if (vivo) setFotoAtual(ia.fotoDataUrl)
      })
      .catch((falha: unknown) => {
        if (vivo) onErro(mensagemErro(falha))
      })
      .finally(() => {
        if (vivo) setCarregando(false)
      })
    return () => {
      vivo = false
    }
  }, [cliente, onErro])

  // Object URL do crop é liberada ao fechar o modal (ou desmontar a seção).
  useEffect(
    () => () => {
      if (cropUrlRef.current) URL.revokeObjectURL(cropUrlRef.current)
    },
    [],
  )

  const aplicarFoto = useCallback(
    async (blob: Blob): Promise<void> => {
      if (!cliente) return
      setProcessando(true)
      try {
        const ia = await cliente.definirFoto(blob)
        setFotoAtual(ia.fotoDataUrl)
        onSucesso("Foto da IA atualizada.")
      } catch (falha: unknown) {
        onErro(mensagemErro(falha))
      } finally {
        setProcessando(false)
      }
    },
    [cliente, onErro, onSucesso],
  )

  const salvarPreset = useCallback(async (): Promise<void> => {
    const preset = presetId ? presetFotoIa(presetId) : undefined
    if (!preset || !cliente) return
    setProcessando(true)
    try {
      const img = await carregarImagem(preset.dataUrl)
      const nw = img.naturalWidth || LADO_EXPORT_MAX
      const nh = img.naturalHeight || LADO_EXPORT_MAX
      await aplicarFoto(exportarRecorte(img, selecaoCentral(nw, nh)))
    } catch (falha: unknown) {
      onErro(mensagemErro(falha))
    } finally {
      setProcessando(false)
    }
  }, [aplicarFoto, cliente, onErro, presetId])

  const aoEscolherArquivo = useCallback(
    async (arquivo: File): Promise<void> => {
      if (!cliente) return
      // Formato: MIME declarado (quando há) precisa estar na whitelist, e a
      // extensão também — bloqueio ANTES de decodificar ou requisitar anything.
      const tipo = (arquivo.type || "").toLowerCase()
      if (tipo !== "" && !(VITRINE_FOTO_IA_MIMES as readonly string[]).includes(tipo)) {
        onErro(MENSAGEM_FORMATO)
        return
      }
      if (!EXTENSAO_FOTO_REGEX.test(arquivo.name.trim())) {
        onErro(MENSAGEM_FORMATO)
        return
      }
      if (arquivo.size > LIMITE_UPLOAD_BYTES) {
        onErro(mensagemLimite(arquivo.size))
        return
      }
      setProcessando(true)
      const url = URL.createObjectURL(arquivo)
      try {
        const img = await carregarImagem(url)
        const nw = img.naturalWidth
        const nh = img.naturalHeight
        if (!nw || !nh) throw new Error(MENSAGEM_DECODIFICACAO)
        const escala = Math.min(LADO_MAX_VISUALIZACAO / nw, LADO_MAX_VISUALIZACAO / nh, 1)
        if (cropUrlRef.current) URL.revokeObjectURL(cropUrlRef.current)
        cropUrlRef.current = url
        setCrop({ url, img, largura: nw, altura: nh, escala, selecao: selecaoCentral(nw, nh) })
      } catch (falha: unknown) {
        URL.revokeObjectURL(url)
        onErro(mensagemErro(falha))
      } finally {
        setProcessando(false)
      }
    },
    [cliente, onErro],
  )

  const fecharCrop = useCallback(() => {
    setCrop(null)
    arrastoRef.current = null
    if (cropUrlRef.current) {
      URL.revokeObjectURL(cropUrlRef.current)
      cropUrlRef.current = null
    }
  }, [])

  const aplicarCrop = useCallback(async (): Promise<void> => {
    if (!crop || !cliente) return
    const { img, selecao } = crop
    fecharCrop()
    setProcessando(true)
    try {
      await aplicarFoto(exportarRecorte(img, selecao))
    } catch (falha: unknown) {
      onErro(mensagemErro(falha))
    } finally {
      setProcessando(false)
    }
  }, [aplicarFoto, cliente, crop, fecharCrop, onErro])

  const removerFoto = useCallback(async (): Promise<void> => {
    if (!cliente) return
    setProcessando(true)
    try {
      const ia = await cliente.removerFoto()
      setFotoAtual(ia.fotoDataUrl)
      setPresetId(null)
      onSucesso("Foto da IA removida — o chat voltou à imagem padrão.")
    } catch (falha: unknown) {
      onErro(mensagemErro(falha))
    } finally {
      setProcessando(false)
    }
  }, [cliente, onErro, onSucesso])

  const pontoFonte = useCallback((evento: { clientX: number; clientY: number }, escala: number) => {
    const rect = areaRef.current?.getBoundingClientRect()
    const esquerda = rect?.left ?? 0
    const topo = rect?.top ?? 0
    return { px: (evento.clientX - esquerda) / escala, py: (evento.clientY - topo) / escala }
  }, [])

  const iniciarArrasto = useCallback(
    (modo: ModoArrasto) => (evento: ReactPointerEvent<HTMLDivElement>) => {
      if (!crop) return
      evento.preventDefault()
      evento.stopPropagation()
      arrastoRef.current = {
        modo,
        iniX: evento.clientX,
        iniY: evento.clientY,
        sel: crop.selecao,
      }
      try {
        evento.currentTarget.setPointerCapture(evento.pointerId)
      } catch {
        // Ambiente sem pointer capture (jsdom): arrasto segue por bubbling.
      }
    },
    [crop],
  )

  const moverArrasto = useCallback(
    (evento: ReactPointerEvent<HTMLDivElement>) => {
      const arrasto = arrastoRef.current
      if (!arrasto) return
      setCrop((atual) => {
        if (!atual) return atual
        // Cantos usam a posição ABSOLUTA do ponteiro na fonte (com origem da
        // área); o corpo usa delta — a origem cancela na subtração.
        const { px, py } = pontoFonte(evento, atual.escala)
        const dx = (evento.clientX - arrasto.iniX) / atual.escala
        const dy = (evento.clientY - arrasto.iniY) / atual.escala
        return {
          ...atual,
          selecao: calcularSelecao(arrasto, px, py, dx, dy, atual),
        }
      })
    },
    [pontoFonte],
  )

  const encerrarArrasto = useCallback(() => {
    arrastoRef.current = null
  }, [])

  const ocupado = processando || desabilitado || !cliente
  const larguraExibida = crop ? Math.max(1, Math.round(crop.largura * crop.escala)) : 0
  const alturaExibida = crop ? Math.max(1, Math.round(crop.altura * crop.escala)) : 0

  return (
    <Stack spacing={1.5} data-testid="secao-imagem-ia">
      <Box>
        <Typography variant="h6" fontWeight={800}>
          Imagem da sua IA
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Escolha a imagem que o atendente mostra no chat: um dos robozinhos
          abaixo ou envie sua própria foto (PNG, JPEG ou WEBP até 5 MB — a
          imagem é recortada num quadrado de até 2 MB).
        </Typography>
      </Box>

      {carregando ? (
        <Stack direction="row" spacing={1.5} alignItems="center">
          <CircularProgress size={22} />
          <Typography variant="body2">Carregando a imagem da sua IA...</Typography>
        </Stack>
      ) : (
        <Stack direction="row" spacing={2} alignItems="center" flexWrap="wrap">
          <Box
            data-testid="preview-foto-ia"
            sx={{
              width: 96,
              height: 96,
              borderRadius: "50%",
              overflow: "hidden",
              border: "2px solid",
              borderColor: "divider",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              bgcolor: "action.hover",
              flexShrink: 0,
            }}
          >
            {fotoAtual ? (
              <Box
                component="img"
                src={fotoAtual}
                alt="Imagem atual da sua IA"
                sx={{ width: "100%", height: "100%", objectFit: "cover" }}
              />
            ) : (
              <Typography variant="caption" color="text.secondary" textAlign="center">
                Imagem padrão
              </Typography>
            )}
          </Box>
          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
            <Button
              variant="contained"
              onClick={() => void salvarPreset()}
              disabled={ocupado || !presetId}
            >
              Salvar imagem escolhida
            </Button>
            <Button variant="outlined" component="label" disabled={ocupado}>
              Enviar minha imagem
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                data-testid="input-foto-ia"
                hidden
                onChange={(evento) => {
                  const arquivo = evento.target.files?.[0]
                  evento.target.value = ""
                  if (arquivo) void aoEscolherArquivo(arquivo)
                }}
              />
            </Button>
            <Button
              variant="text"
              color="error"
              onClick={() => void removerFoto()}
              disabled={ocupado || !fotoAtual}
            >
              Remover foto
            </Button>
            {processando && <CircularProgress size={20} />}
          </Stack>
        </Stack>
      )}

      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))",
          gap: 1.5,
        }}
      >
        {PRESETS_FOTO_IA.map((preset) => {
          const selecionado = preset.id === presetId
          return (
            <Box
              key={preset.id}
              component="button"
              type="button"
              onClick={() => setPresetId(selecionado ? null : preset.id)}
              aria-pressed={selecionado}
              aria-label={`Preset ${preset.nome}`}
              data-testid={`preset-${preset.id}`}
              disabled={ocupado}
              sx={{
                p: 1,
                border: "2px solid",
                borderColor: selecionado ? "primary.main" : "divider",
                bgcolor: selecionado ? "primary.50" : "background.paper",
                borderRadius: 2,
                cursor: ocupado ? "default" : "pointer",
                outline: selecionado ? "3px solid" : "none",
                outlineColor: selecionado ? "primary.light" : "transparent",
                opacity: ocupado ? 0.6 : 1,
                textAlign: "center",
                "&:hover": { borderColor: "primary.main" },
              }}
            >
              <Box
                component="img"
                src={preset.dataUrl}
                alt=""
                sx={{ width: 64, height: 64, display: "block", mx: "auto", pointerEvents: "none" }}
              />
              <Typography variant="caption" fontWeight={selecionado ? 700 : 400}>
                {preset.nome}
              </Typography>
            </Box>
          )
        })}
      </Box>

      <Dialog open={!!crop} onClose={fecharCrop} maxWidth="sm" fullWidth>
        {crop && (
          <>
            <DialogTitle>Recortar imagem da IA</DialogTitle>
            <DialogContent>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
                Arraste o quadrado para reposicionar e puxe uma alça de canto
                para redimensionar. A imagem salva sai quadrada (512×512).
              </Typography>
              <Box
                ref={areaRef}
                data-testid="area-crop"
                onPointerMove={moverArrasto}
                onPointerUp={encerrarArrasto}
                onPointerCancel={encerrarArrasto}
                sx={{
                  position: "relative",
                  width: larguraExibida,
                  height: alturaExibida,
                  mx: "auto",
                  border: "1px solid",
                  borderColor: "divider",
                  borderRadius: 1,
                  overflow: "hidden",
                  touchAction: "none",
                  userSelect: "none",
                }}
              >
                <Box
                  component="img"
                  src={crop.url}
                  alt="Pré-visualização do recorte"
                  draggable={false}
                  sx={{
                    display: "block",
                    width: larguraExibida,
                    height: alturaExibida,
                    pointerEvents: "none",
                  }}
                />
                <Box
                  data-testid="selecao-crop"
                  onPointerDown={iniciarArrasto("mover")}
                  sx={{
                    position: "absolute",
                    left: crop.selecao.x * crop.escala,
                    top: crop.selecao.y * crop.escala,
                    width: crop.selecao.lado * crop.escala,
                    height: crop.selecao.lado * crop.escala,
                    border: "2px solid #fff",
                    boxShadow: "0 0 0 9999px rgba(0,0,0,0.45)",
                    cursor: "move",
                    touchAction: "none",
                    boxSizing: "border-box",
                  }}
                >
                  {(Object.keys(POSICAO_ALCA) as (keyof typeof POSICAO_ALCA)[]).map((canto) => (
                    <Box
                      key={canto}
                      data-testid={`ala-crop-${canto}`}
                      onPointerDown={iniciarArrasto(canto)}
                      sx={{
                        position: "absolute",
                        width: 18,
                        height: 18,
                        bgcolor: "primary.main",
                        border: "2px solid #fff",
                        borderRadius: "4px",
                        touchAction: "none",
                        ...POSICAO_ALCA[canto],
                      }}
                    />
                  ))}
                </Box>
              </Box>
            </DialogContent>
            <DialogActions>
              <Button onClick={fecharCrop}>Cancelar</Button>
              <Button variant="contained" onClick={() => void aplicarCrop()}>
                Aplicar recorte
              </Button>
            </DialogActions>
          </>
        )}
      </Dialog>
    </Stack>
  )
}
