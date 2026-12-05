/**
 * RENDER EXECUTOR — captura headless do pipeline de vídeo (macro #11,
 * subtarefa 5; Manual Global §2).
 *
 * Abstração única para "transformar HTML/URL em PNG na resolução pedida":
 * - `local`: chrome do container (spawn direto);
 * - `ssh`:   chrome/ffmpeg existem no HOST (falha conhecida §10) — uma única
 *   chamada `ssh -o BatchMode=yes <host> bash -s` com o script no STDIN e o
 *   PNG de volta em base64 entre marcadores (payload nunca passa por aspas
 *   de shell: tudo que vem de fora é base64);
 * - `fake`:  determinístico, para testes (PNG com as dimensões pedidas).
 *
 * Zero hardcode de ambiente: transporte, binários, tmpDir, host SSH, budget
 * e timeout vêm de ENV (`RENDER_TRANSPORT`, `RENDER_CHROME_BIN`,
 * `RENDER_TMP_DIR`, `RENDER_SSH_HOST`, `RENDER_SSH_BIN`, `RENDER_SSH_ARGS`,
 * `RENDER_VIRTUAL_TIME_BUDGET_MS`, `RENDER_TIMEOUT_MS`). O binário padrão é o
 * NOME `google-chrome` resolvido no PATH — nunca um caminho absoluto.
 *
 * Flags de captura idênticas ao Manual §2:
 *   --headless=new --disable-gpu --hide-scrollbars
 *   --force-device-scale-factor=1 --window-size=W,H --virtual-time-budget=8000
 *   --screenshot=<out.png> <alvo>
 */
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FalhaPermanenteError, FalhaTransitoriaError } from "../../../../common/fila/tipos"

// ============================================================================
// Configuração (env → config; nunca o contrário)
// ============================================================================

export const TRANSPORTES_RENDER = ["local", "ssh", "fake"] as const
export type TransporteRender = (typeof TRANSPORTES_RENDER)[number]

export const VIRTUAL_TIME_BUDGET_PADRAO_MS = 8000
const TIMEOUT_PADRAO_MS = 120_000

export interface ConfigRenderExecutor {
  transporte: TransporteRender
  /** Nome do binário (PATH) ou caminho vindos de RENDER_CHROME_BIN. */
  chromeBin: string
  tmpDir: string
  virtualTimeBudgetMs: number
  timeoutMs: number
  ssh: { bin: string; host: string; extraArgs: string[] } | null
}

function inteiroPositivo(valor: string | undefined, padrao: number, chave: string): number {
  if (valor == null || !valor.trim()) return padrao
  const n = Number(valor.trim())
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`config de render: ${chave}="${valor}" não é um inteiro positivo`)
  }
  return n
}

function slugAmbiente(valor: string): string {
  return valor
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

export function montarConfigRender(
  env: Record<string, string | undefined> = process.env,
): ConfigRenderExecutor {
  const transporteBruto = (env.RENDER_TRANSPORT ?? "local").trim().toLowerCase()
  if (!TRANSPORTES_RENDER.includes(transporteBruto as TransporteRender)) {
    throw new Error(
      `RENDER_TRANSPORT="${env.RENDER_TRANSPORT}" inválido (esperado: ${TRANSPORTES_RENDER.join(" | ")})`,
    )
  }
  const transporte = transporteBruto as TransporteRender
  const sshHost = env.RENDER_SSH_HOST?.trim() ?? ""
  if (transporte === "ssh" && !sshHost) {
    throw new Error(
      "RENDER_TRANSPORT=ssh exige RENDER_SSH_HOST (ex.: alias do ~/.ssh/config) — endpoint não existe em código",
    )
  }
  return {
    transporte,
    chromeBin: env.RENDER_CHROME_BIN?.trim() || "google-chrome",
    tmpDir: env.RENDER_TMP_DIR?.trim() || join(tmpdir(), "marketingglobal-render"),
    virtualTimeBudgetMs: inteiroPositivo(
      env.RENDER_VIRTUAL_TIME_BUDGET_MS,
      VIRTUAL_TIME_BUDGET_PADRAO_MS,
      "RENDER_VIRTUAL_TIME_BUDGET_MS",
    ),
    timeoutMs: inteiroPositivo(env.RENDER_TIMEOUT_MS, TIMEOUT_PADRAO_MS, "RENDER_TIMEOUT_MS"),
    ssh:
      transporte === "ssh"
        ? {
            bin: env.RENDER_SSH_BIN?.trim() || "ssh",
            host: sshHost,
            extraArgs: (env.RENDER_SSH_ARGS ?? "").split(/\s+/).filter(Boolean),
          }
        : null,
  }
}

// ============================================================================
// Contrato do executor
// ============================================================================

export interface PedidoCaptura {
  /** Identificador do artefato (slide3, demo1…) — entra no nome do temporário. */
  rotulo: string
  /** HTML completo (escrita em arquivo temporário) OU URL — um dos dois. */
  html?: string
  url?: string
  largura: number
  altura: number
}

export interface ResultadoCaptura {
  bytes: Uint8Array
  transporte: TransporteRender
  largura: number
  altura: number
  alvo: "html" | "url"
}

export interface RenderExecutor {
  readonly transporte: TransporteRender
  capturar(pedido: PedidoCaptura): Promise<ResultadoCaptura>
}

// ============================================================================
// Porta de execução de processos (injetável — testes sem filho real)
// ============================================================================

export interface ExecucaoProcesso {
  stdout: Buffer
  stderr: Buffer
  code: number | null
  timedOut: boolean
}

export interface PortaExecucao {
  executar(
    bin: string,
    args: string[],
    opts: { stdin?: string; timeoutMs: number; signal?: AbortSignal },
  ): Promise<ExecucaoProcesso>
}

export const portaExecucaoNode: PortaExecucao = {
  executar(bin, args, { stdin, timeoutMs, signal }) {
    return new Promise<ExecucaoProcesso>((resolver, rejeitar) => {
      let filho: ReturnType<typeof spawn>
      try {
        filho = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] })
      } catch (erro) {
        rejeitar(new FalhaPermanenteError(`falha ao iniciar "${bin}": ${String(erro)}`))
        return
      }
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let timedOut = false
      let assentado = false
      const timer = setTimeout(() => {
        timedOut = true
        filho.kill("SIGKILL")
      }, timeoutMs)
      const abortar = () => {
        timedOut = true
        filho.kill("SIGKILL")
      }
      signal?.addEventListener("abort", abortar)
      filho.stdout?.on("data", (c: Buffer) => stdout.push(c))
      filho.stderr?.on("data", (c: Buffer) => stderr.push(c))
      filho.on("error", (erro: NodeJS.ErrnoException) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", abortar)
        if (erro.code === "ENOENT") {
          rejeitar(
            new FalhaPermanenteError(
              `binário "${bin}" indisponível neste ambiente (instale/Configure RENDER_CHROME_BIN ou use RENDER_TRANSPORT=ssh)`,
            ),
          )
          return
        }
        rejeitar(new FalhaTransitoriaError(`processo "${bin}" falhou: ${erro.message}`))
      })
      filho.on("close", (code) => {
        clearTimeout(timer)
        if (assentado) return
        assentado = true
        signal?.removeEventListener("abort", abortar)
        resolver({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), code, timedOut })
      })
      if (filho.stdin) {
        if (stdin != null) filho.stdin.write(stdin)
        filho.stdin.end()
      }
    })
  },
}

// ============================================================================
// Flags do chrome (Manual §2) — exportadas p/ asserção em teste
// ============================================================================

export function argsChromeHeadless(
  cfg: Pick<ConfigRenderExecutor, "virtualTimeBudgetMs">,
  pedido: Pick<PedidoCaptura, "largura" | "altura">,
  alvo: string,
  arquivoSaida: string,
): string[] {
  return [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--force-device-scale-factor=1",
    `--window-size=${pedido.largura},${pedido.altura}`,
    `--virtual-time-budget=${cfg.virtualTimeBudgetMs}`,
    `--screenshot=${arquivoSaida}`,
    alvo,
  ]
}

function validarPedido(pedido: PedidoCaptura): "html" | "url" {
  const temHtml = typeof pedido.html === "string" && pedido.html.length > 0
  const temUrl = typeof pedido.url === "string" && /^https?:\/\//i.test(pedido.url)
  if (!temHtml && !temUrl) {
    throw new FalhaPermanenteError(`captura ${pedido.rotulo}: informe html ou url http(s)`)
  }
  if (
    !Number.isSafeInteger(pedido.largura) ||
    !Number.isSafeInteger(pedido.altura) ||
    pedido.largura <= 0 ||
    pedido.altura <= 0
  ) {
    throw new FalhaPermanenteError(
      `captura ${pedido.rotulo}: resolução inválida ${pedido.largura}x${pedido.altura}`,
    )
  }
  return temUrl && !temHtml ? "url" : "html"
}

const MARCADOR_INICIO = "__MG_PNG_B64__"

function interpretarBase64Retorno(stdout: Buffer, rotulo: string): Uint8Array {
  const saida = stdout.toString("utf8")
  const ini = saida.indexOf(MARCADOR_INICIO)
  const fim = saida.indexOf(MARCADOR_INICIO, ini + MARCADOR_INICIO.length)
  if (ini < 0 || fim < 0) {
    throw new FalhaTransitoriaError(
      `captura ${rotulo}: transporte ssh não devolveu o PNG (stdout sem marcador)`,
    )
  }
  const b64 = saida.slice(ini + MARCADOR_INICIO.length, fim).replace(/\s+/g, "")
  const bytes = Buffer.from(b64, "base64")
  if (bytes.length === 0) {
    throw new FalhaTransitoriaError(`captura ${rotulo}: PNG voltou vazio pelo ssh`)
  }
  return new Uint8Array(bytes)
}

// ============================================================================
// Transporte local (chrome no container)
// ============================================================================

export class RenderExecutorLocal implements RenderExecutor {
  readonly transporte = "local" as const

  constructor(
    private readonly cfg: ConfigRenderExecutor,
    private readonly porta: PortaExecucao = portaExecucaoNode,
  ) {}

  async capturar(pedido: PedidoCaptura): Promise<ResultadoCaptura> {
    const alvo = validarPedido(pedido)
    const id = `${slugAmbiente(pedido.rotulo) || "captura"}-${randomUUID()}`
    const arquivoHtml = join(this.cfg.tmpDir, `${id}.html`)
    const arquivoPng = join(this.cfg.tmpDir, `${id}.png`)
    await mkdir(this.cfg.tmpDir, { recursive: true })
    try {
      let destino = pedido.url ?? ""
      if (alvo === "html") {
        await writeFile(arquivoHtml, pedido.html ?? "", "utf8")
        destino = `file://${arquivoHtml}`
      }
      const execucao = await this.porta.executar(
        this.cfg.chromeBin,
        argsChromeHeadless(this.cfg, pedido, destino, arquivoPng),
        { timeoutMs: this.cfg.timeoutMs },
      )
      if (execucao.timedOut) {
        throw new FalhaTransitoriaError(
          `captura ${pedido.rotulo}: chrome excedeu ${this.cfg.timeoutMs}ms`,
        )
      }
      let bytes: Buffer
      try {
        bytes = await readFile(arquivoPng)
      } catch {
        throw new FalhaTransitoriaError(
          `captura ${pedido.rotulo}: chrome não gerou screenshot (exit ${String(execucao.code)}; ` +
            `${execucao.stderr.toString("utf8").slice(0, 200)})`,
        )
      }
      if (bytes.length === 0) {
        throw new FalhaTransitoriaError(`captura ${pedido.rotulo}: screenshot vazio`)
      }
      return {
        bytes: new Uint8Array(bytes),
        transporte: this.transporte,
        largura: pedido.largura,
        altura: pedido.altura,
        alvo,
      }
    } finally {
      await rm(arquivoHtml, { force: true }).catch(() => "no-op")
      await rm(arquivoPng, { force: true }).catch(() => "no-op")
    }
  }
}

// ============================================================================
// Transporte SSH (chrome no host — falha conhecida §10)
// ============================================================================

export class RenderExecutorSsh implements RenderExecutor {
  readonly transporte = "ssh" as const

  constructor(
    private readonly cfg: ConfigRenderExecutor,
    private readonly porta: PortaExecucao = portaExecucaoNode,
  ) {
    if (!cfg.ssh?.host) {
      throw new FalhaPermanenteError("executor ssh sem RENDER_SSH_HOST configurado")
    }
  }

  /** Script remoto: só base64 no corpo — nada de HTML/URL entre aspas de shell. */
  private montarScript(pedido: PedidoCaptura, alvo: "html" | "url"): string {
    const d = this.cfg.tmpDir.replace(/'/g, "")
    const bin = this.cfg.chromeBin.replace(/'/g, "")
    const id = `${slugAmbiente(pedido.rotulo) || "captura"}-${randomUUID()}`
    const linhas = [
      "set -e",
      `d='${d}'`,
      `mkdir -p "$d"`,
      `p="$d/${id}.png"`,
      't=""',
    ]
    if (alvo === "html") {
      const b64 = Buffer.from(pedido.html ?? "", "utf8").toString("base64")
      linhas.push(`f="$d/${id}.html"`, `printf '%s' '${b64}' | base64 -d > "$f"`, 't="file://$f"')
    } else {
      const b64 = Buffer.from(pedido.url ?? "", "utf8").toString("base64")
      linhas.push(`t=$(printf '%s' '${b64}' | base64 -d)`)
    }
    const argsChrome = argsChromeHeadless(this.cfg, pedido, '"$t"', '"$p"')
      .map((a) => `'${a.replace(/'/g, "")}'`)
      .join(" ")
    linhas.push(
      `${bin} ${argsChrome} >/dev/null 2>&1 || true`,
      `test -s "$p"`,
      `printf '%s' '${MARCADOR_INICIO}'`,
      `base64 "$p" | tr -d '\\n'`,
      `printf '%s' '${MARCADOR_INICIO}'`,
      'rm -f "$p"',
      alvo === "html" ? 'rm -f "$f"' : "true",
    )
    return linhas.join("\n")
  }

  async capturar(pedido: PedidoCaptura): Promise<ResultadoCaptura> {
    const alvo = validarPedido(pedido)
    const ssh = this.cfg.ssh as { bin: string; host: string; extraArgs: string[] }
    const args = ["-o", "BatchMode=yes", ...ssh.extraArgs, ssh.host, "bash", "-s"]
    const execucao = await this.porta.executar(ssh.bin, args, {
      stdin: this.montarScript(pedido, alvo),
      timeoutMs: this.cfg.timeoutMs,
    })
    if (execucao.timedOut) {
      throw new FalhaTransitoriaError(
        `captura ${pedido.rotulo}: ssh/execução excedeu ${this.cfg.timeoutMs}ms`,
      )
    }
    if (execucao.code !== 0) {
      throw new FalhaTransitoriaError(
        `captura ${pedido.rotulo}: script remoto falhou (exit ${String(execucao.code)}; ` +
          `${execucao.stderr.toString("utf8").slice(0, 200)})`,
      )
    }
    return {
      bytes: interpretarBase64Retorno(execucao.stdout, pedido.rotulo),
      transporte: this.transporte,
      largura: pedido.largura,
      altura: pedido.altura,
      alvo,
    }
  }
}

// ============================================================================
// Transporte fake (determinístico — sem processo filho)
// ============================================================================

/** PNG mínimo válido (assinatura + IHDR com dimensões + IEND). */
export function pngSolido(largura: number, altura: number, semente = 0): Uint8Array {
  const chunk = (tipo: string, payload: Buffer): Buffer => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(payload.length, 0)
    const cabecalho = Buffer.concat([Buffer.from(tipo, "ascii"), payload])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(0, 0) // leitor do projeto valida assinatura/IHDR, não CRC
    return Buffer.concat([len, cabecalho, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(largura, 0)
  ihdr.writeUInt32BE(altura, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  // "corpo" determinístico a partir da semente: rótulos diferentes → hashes
  // diferentes; mesma entrada → mesmos bytes (idempotência do retry).
  const corpo = Buffer.alloc(64, (Math.abs(Math.trunc(semente)) % 251) + 1)
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", corpo),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  )
}

export class RenderExecutorFake implements RenderExecutor {
  readonly transporte = "fake" as const
  /** Pedidos recebidos — asserção em teste. */
  readonly pedidos: PedidoCaptura[] = []

  async capturar(pedido: PedidoCaptura): Promise<ResultadoCaptura> {
    const alvo = validarPedido(pedido)
    this.pedidos.push({ ...pedido })
    let semente = 0
    for (const ch of `${pedido.rotulo}|${alvo}`) semente = (semente * 31 + ch.charCodeAt(0)) | 0
    return {
      bytes: pngSolido(pedido.largura, pedido.altura, semente),
      transporte: this.transporte,
      largura: pedido.largura,
      altura: pedido.altura,
      alvo,
    }
  }
}

// ============================================================================
// Fábrica por env
// ============================================================================

export function criarRenderExecutor(
  env: Record<string, string | undefined> = process.env,
  porta: PortaExecucao = portaExecucaoNode,
): RenderExecutor {
  const cfg = montarConfigRender(env)
  switch (cfg.transporte) {
    case "fake":
      return new RenderExecutorFake()
    case "ssh":
      return new RenderExecutorSsh(cfg, porta)
    case "local":
      return new RenderExecutorLocal(cfg, porta)
  }
}
