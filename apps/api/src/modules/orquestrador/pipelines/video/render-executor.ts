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
 *
 * Subtarefa 6 (etapa B do vídeo) acrescenta `executarMidia`: mesma porta de
 * execução, mesma política de transporte (local/ssh/fake), para rodar
 * ffmpeg/ffprobe sobre um lote de arquivos temporários (mp3/png/ass → mp4).
 * Nada de argv passa por aspas de shell no ssh: cada comando vira um blob
 * NUL-separado em base64 executado via `xargs -0`; arquivos atravessam a
 * linha de comando sempre em base64 entre marcadores `__MG_*__`.
 * Env extra: `RENDER_FFMPEG_BIN`, `RENDER_FFPROBE_BIN`,
 * `RENDER_MONTAGEM_TIMEOUT_MS`.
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
const MONTAGEM_TIMEOUT_PADRAO_MS = 600_000

export interface ConfigRenderExecutor {
  transporte: TransporteRender
  /** Nome do binário (PATH) ou caminho vindos de RENDER_CHROME_BIN. */
  chromeBin: string
  /** Binário ffmpeg (default NOME no PATH — regra do chromeBin também aqui). */
  ffmpegBin: string
  /** Binário ffprobe (default NOME no PATH). */
  ffprobeBin: string
  tmpDir: string
  virtualTimeBudgetMs: number
  timeoutMs: number
  /** Timeout de comandos de mídia (montagem ffmpeg inteira; default 10min). */
  montagemTimeoutMs: number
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
    ffmpegBin: env.RENDER_FFMPEG_BIN?.trim() || "ffmpeg",
    ffprobeBin: env.RENDER_FFPROBE_BIN?.trim() || "ffprobe",
    tmpDir: env.RENDER_TMP_DIR?.trim() || join(tmpdir(), "marketingglobal-render"),
    virtualTimeBudgetMs: inteiroPositivo(
      env.RENDER_VIRTUAL_TIME_BUDGET_MS,
      VIRTUAL_TIME_BUDGET_PADRAO_MS,
      "RENDER_VIRTUAL_TIME_BUDGET_MS",
    ),
    timeoutMs: inteiroPositivo(env.RENDER_TIMEOUT_MS, TIMEOUT_PADRAO_MS, "RENDER_TIMEOUT_MS"),
    montagemTimeoutMs: inteiroPositivo(
      env.RENDER_MONTAGEM_TIMEOUT_MS,
      MONTAGEM_TIMEOUT_PADRAO_MS,
      "RENDER_MONTAGEM_TIMEOUT_MS",
    ),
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
// Mídia (subtarefa 6) — ffmpeg/ffprobe sobre lote de arquivos temporários
// ============================================================================

export interface ComandoMidia {
  binaria: "ffmpeg" | "ffprobe"
  /**
   * argv SEM o executável (o binário vem da config — `RENDER_FFMPEG_BIN` /
   * `RENDER_FFPROBE_BIN`, por NOME no PATH, regra do chromeBin). Tokens
   * `{F:nome}`/`{O:nome}` viram o caminho real do arquivo `nome` na sessão
   * temporária (input e output, mesmo diretório).
   */
  args: string[]
}

export interface PedidoMidia {
  rotulo: string
  /** Arquivos enviados para a sessão de trabalho (nome → bytes). */
  enviar?: Array<{ nome: string; bytes: Uint8Array }>
  /** Executados em ordem no MESMO diretório de sessão. */
  comandos: ComandoMidia[]
  /** Nomes de arquivos a devolver após os comandos (ex.: promo.mp4). */
  capturar?: string[]
  /** Override do timeout por pedido (senão ffmpeg=montageMs, ffprobe=timeoutMs). */
  timeoutMs?: number
}

export interface ResultadoMidia {
  transporte: TransporteRender
  /** stdout de cada comando, na ordem. */
  saidas: string[]
  /** Conteúdo dos arquivos pedidos em `capturar`. */
  arquivos: Record<string, Uint8Array>
}

export interface ExecutorMidia {
  executarMidia(pedido: PedidoMidia): Promise<ResultadoMidia>
}

export type RenderExecutorMidia = RenderExecutor & ExecutorMidia

const NOME_ARQUIVO_MIDIA = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** Nome de arquivo de sessão: só [A-Za-z0-9._-], sem path, sem "..". */
export function nomeSeguroArquivoMidia(nome: string): string {
  if (!NOME_ARQUIVO_MIDIA.test(nome) || nome.includes("..")) {
    throw new FalhaPermanenteError(`midia: nome de arquivo inválido "${nome}"`)
  }
  return nome
}

const TOKEN_ARQUIVO_MIDIA = /\{[FO]:([A-Za-z0-9._-]+)\}/g

const CAMINHO_BINARIO_MIDIA = /^[A-Za-z0-9._/+:@-]+$/

/**
 * Binário de mídia (ffmpeg/ffprobe) vem da config e entra citado no script
 * ssh como `$0` do `sh -c`: só caminho com charset conservador, sem aspas,
 * espaços ou metacaracteres de shell. Conteúdo (args/tokens) jamais passa
 * por aqui — segue em base64.
 */
export function binSeguroMidia(bin: string, rotulo: string): string {
  if (!bin || !CAMINHO_BINARIO_MIDIA.test(bin)) {
    throw new FalhaPermanenteError(
      `midia ${rotulo}: binário da config inválido para shell ("${bin}")`,
    )
  }
  return bin
}

/** Troca `{F:nome}`/`{O:nome}` pelo caminho `<dir>/<nome>` da sessão. */
export function resolverTokensMidia(arg: string, dir: string): string {
  return arg.replace(TOKEN_ARQUIVO_MIDIA, (_m, nome: string) => `${dir}/${nomeSeguroArquivoMidia(nome)}`)
}

function argvBase64(args: string[]): string {
  return Buffer.from(args.join("\0"), "utf8").toString("base64")
}

function decodificarMarcadores(stdout: Buffer, rotulo: string): {
  rcs: number[]
  saidas: string[]
  stderrs: string[]
  arquivos: Record<string, Uint8Array>
} {
  const texto = stdout.toString("utf8")
  const rcs: number[] = []
  const saidas: string[] = []
  const stderrs: string[] = []
  let i = 0
  for (;;) {
    const m = new RegExp(`__MG_RC${i}__(\\d+)__MG_RCF__`).exec(texto)
    if (!m) break
    rcs.push(Number(m[1]))
    const s = new RegExp(`__MG_S${i}__([A-Za-z0-9+/=]*)__MG_SI${i}__`).exec(texto)
    saidas.push(s ? Buffer.from(s[1] ?? "", "base64").toString("utf8") : "")
    const e = new RegExp(`__MG_E${i}__([A-Za-z0-9+/=]*)__MG_EI${i}__`).exec(texto)
    stderrs.push(e ? Buffer.from(e[1] ?? "", "base64").toString("utf8") : "")
    i += 1
  }
  if (rcs.length === 0) {
    throw new FalhaTransitoriaError(
      `midia ${rotulo}: transporte ssh não devolveu marcadores de execução`,
    )
  }
  const arquivos: Record<string, Uint8Array> = {}
  for (const m of texto.matchAll(/__MG_F_([A-Za-z0-9._-]+)__([A-Za-z0-9+/=]*)__MG_FI_\1__/g)) {
    const bytes = Buffer.from(m[2] ?? "", "base64")
    if (bytes.length > 0) arquivos[m[1] as string] = new Uint8Array(bytes)
  }
  return { rcs, saidas, stderrs, arquivos }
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

export class RenderExecutorLocal implements RenderExecutorMidia {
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

  /** ffmpeg/ffprobe local: sessão temporária própria, sempre limpa no fim. */
  async executarMidia(pedido: PedidoMidia): Promise<ResultadoMidia> {
    const dir = join(this.cfg.tmpDir, `midia-${slugAmbiente(pedido.rotulo) || "sess"}-${randomUUID()}`)
    await mkdir(dir, { recursive: true })
    try {
      for (const arquivo of pedido.enviar ?? []) {
        await writeFile(join(dir, nomeSeguroArquivoMidia(arquivo.nome)), Buffer.from(arquivo.bytes))
      }
      const saidas: string[] = []
      for (const comando of pedido.comandos) {
        const bin = comando.binaria === "ffprobe" ? this.cfg.ffprobeBin : this.cfg.ffmpegBin
        if (!Array.isArray(comando.args) || comando.args.length === 0) {
          throw new FalhaPermanenteError(`midia ${pedido.rotulo}: comando sem argv`)
        }
        const argv = [bin, ...comando.args.map((a) => resolverTokensMidia(a, dir))]
        const timeoutMs =
          pedido.timeoutMs ??
          (comando.binaria === "ffprobe" ? this.cfg.timeoutMs : this.cfg.montagemTimeoutMs)
        const execucao = await this.porta.executar(argv[0] as string, argv.slice(1), {
          timeoutMs,
        })
        if (execucao.timedOut) {
          throw new FalhaTransitoriaError(
            `midia ${pedido.rotulo}: ${bin} excedeu ${timeoutMs}ms`,
          )
        }
        if (execucao.code !== 0) {
          throw new FalhaTransitoriaError(
            `midia ${pedido.rotulo}: ${bin} exit ${String(execucao.code)}: ` +
              `${execucao.stderr.toString("utf8").slice(-400)}`,
          )
        }
        saidas.push(execucao.stdout.toString("utf8"))
      }
      const arquivos: Record<string, Uint8Array> = {}
      for (const nome of pedido.capturar ?? []) {
        const seguro = nomeSeguroArquivoMidia(nome)
        let bytes: Buffer
        try {
          bytes = await readFile(join(dir, seguro))
        } catch {
          throw new FalhaTransitoriaError(`midia ${pedido.rotulo}: ${seguro} não foi produzido`)
        }
        if (bytes.length === 0) {
          throw new FalhaTransitoriaError(`midia ${pedido.rotulo}: ${seguro} vazio`)
        }
        arquivos[seguro] = new Uint8Array(bytes)
      }
      return { transporte: this.transporte, saidas, arquivos }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => "no-op")
    }
  }
}

// ============================================================================
// Transporte SSH (chrome no host — falha conhecida §10)
// ============================================================================

export class RenderExecutorSsh implements RenderExecutorMidia {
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
    // FIX 2026-12-15 (Marketing Global E2E): args do chrome SEM aspas simples.
    // Com aspas, '"$t"'/'"$p"' viravam literais no shell remoto (chrome recebia
    // --screenshot="$p" literal) e a captura morria com exit 1. Os valores não
    // contêm espaços/aspas (tmpDir sem charset perigoso, id = slug+uuid), então
    // o split por espaço do shell remoto é seguro.
    const argsChrome = argsChromeHeadless(this.cfg, pedido, '"$t"', '"$p"')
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

  /**
   * Script remoto de mídia: inputs em base64, cada comando vira um blob
   * NUL-separado em base64 (só args — o binário vem da config, validado e
   * citado uma única vez como `$0` do `sh -c`, então comando ausente no
   * host ainda devolve rc 127). Aspas de shell jamais tocam argv/paths de
   * conteúdo; stdout/stderr/rc voltam entre marcadores `__MG_*__` e os
   * outputs pedidos em base64 no stdout.
   */
  private montarScriptMidia(pedido: PedidoMidia): string {
    // Sessão única por pedido (jobs concorrentes nunca compartilham nomes).
    const dir = `${this.cfg.tmpDir.replace(/'/g, "")}/midia-${slugAmbiente(pedido.rotulo) || "sess"}-${randomUUID()}`
    const linhas: string[] = ["set +e", `d='${dir}'`, 'mkdir -p "$d" || exit 86']
    for (const arquivo of pedido.enviar ?? []) {
      const nome = nomeSeguroArquivoMidia(arquivo.nome)
      const b64 = Buffer.from(arquivo.bytes).toString("base64")
      linhas.push(`printf '%s' '${b64}' | base64 -d > "$d/${nome}" || exit 87`)
    }
    pedido.comandos.forEach((comando, i) => {
      if (!Array.isArray(comando.args) || comando.args.length === 0) {
        throw new FalhaPermanenteError(`midia ${pedido.rotulo}: comando ${i} sem argv`)
      }
      const bin = binSeguroMidia(
        comando.binaria === "ffprobe" ? this.cfg.ffprobeBin : this.cfg.ffmpegBin,
        pedido.rotulo,
      )
      const b64Args = argvBase64(comando.args.map((a) => resolverTokensMidia(a, dir)))
      linhas.push(
        `printf '%s' '${b64Args}' | base64 -d | xargs -0 -x sh -c 'exec "$0" "$@"' '${bin}' > "$d/__s${i}.out" 2> "$d/__s${i}.err"`,
        `rc${i}=$?`,
      )
    })
    pedido.comandos.forEach((_comando, i) => {
      linhas.push(
        `printf '__MG_RC${i}__%s__MG_RCF__\\n' "$rc${i}"`,
        `printf '__MG_S${i}__'; base64 "$d/__s${i}.out" 2>/dev/null | tr -d '\\n'; printf '__MG_SI${i}__\\n'`,
        `printf '__MG_E${i}__'; tail -c 600 "$d/__s${i}.err" 2>/dev/null | base64 | tr -d '\\n'; printf '__MG_EI${i}__\\n'`,
      )
    })
    for (const nome of (pedido.capturar ?? []).map(nomeSeguroArquivoMidia)) {
      linhas.push(
        `printf '__MG_F_${nome}__'; base64 "$d/${nome}" 2>/dev/null | tr -d '\\n'; printf '__MG_FI_${nome}__\\n'`,
      )
    }
    for (const nome of (pedido.capturar ?? []).map(nomeSeguroArquivoMidia)) {
      linhas.push(`rm -f "$d/${nome}"`)
    }
    for (let i = 0; i < pedido.comandos.length; i += 1) {
      linhas.push(`rm -f "$d/__s${i}.out" "$d/__s${i}.err"`)
    }
    linhas.push('rm -rf "$d"', "true")
    return linhas.join("\n")
  }

  async executarMidia(pedido: PedidoMidia): Promise<ResultadoMidia> {
    const ssh = this.cfg.ssh as { bin: string; host: string; extraArgs: string[] }
    const args = ["-o", "BatchMode=yes", ...ssh.extraArgs, ssh.host, "bash", "-s"]
    const timeoutMs =
      pedido.timeoutMs ??
      (pedido.comandos.some((c) => c.binaria === "ffmpeg")
        ? this.cfg.montagemTimeoutMs
        : this.cfg.timeoutMs)
    const execucao = await this.porta.executar(ssh.bin, args, {
      stdin: this.montarScriptMidia(pedido),
      timeoutMs,
    })
    if (execucao.timedOut) {
      throw new FalhaTransitoriaError(
        `midia ${pedido.rotulo}: ssh/execução excedeu ${timeoutMs}ms`,
      )
    }
    if (execucao.code !== 0) {
      throw new FalhaTransitoriaError(
        `midia ${pedido.rotulo}: script remoto falhou (exit ${String(execucao.code)}; ` +
          `${execucao.stderr.toString("utf8").slice(-200)})`,
      )
    }
    const { rcs, saidas, stderrs, arquivos } = decodificarMarcadores(execucao.stdout, pedido.rotulo)
    for (let i = 0; i < rcs.length; i += 1) {
      const rc = rcs[i] as number
      if (rc === 0) continue
      const bin = pedido.comandos[i]?.binaria ?? "comando"
      const detalhe = (stderrs[i] ?? "").slice(-400)
      if (rc === 127) {
        throw new FalhaPermanenteError(
          `midia ${pedido.rotulo}: ${bin} não existe no host ssh (${detalhe})`,
        )
      }
      throw new FalhaTransitoriaError(
        `midia ${pedido.rotulo}: ${bin} exit ${rc} no host (${detalhe})`,
      )
    }
    for (const nome of (pedido.capturar ?? []).map(nomeSeguroArquivoMidia)) {
      if (!arquivos[nome] || arquivos[nome]!.length === 0) {
        throw new FalhaTransitoriaError(
          `midia ${pedido.rotulo}: ${nome} não foi devolvido pelo host`,
        )
      }
    }
    return { transporte: this.transporte, saidas, arquivos }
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

export class RenderExecutorFake implements RenderExecutorMidia {
  readonly transporte = "fake" as const
  /** Pedidos recebidos — asserção em teste. */
  readonly pedidos: PedidoCaptura[] = []

  /** Fake é só de captura: ffmpeg/ffprobe determinístico não existe. */
  async executarMidia(pedido: PedidoMidia): Promise<ResultadoMidia> {
    void pedido
    throw new FalhaPermanenteError(
      "RenderExecutorFake não executa mídia (ffmpeg/ffprobe) — use RENDER_TRANSPORT=local ou ssh",
    )
  }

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
): RenderExecutorMidia {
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
