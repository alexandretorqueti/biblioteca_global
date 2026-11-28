/**
 * VitrineIngestService — pipeline de ingest de conhecimento pós-pagamento
 * (vitrine-ia — macro #10, posição 6/11 — subtarefa 1; REQ-F-021).
 *
 * Disparado em fire-and-forget pelo webhook quando o pedido transiciona para
 * 'pago'. Para cada linha de `documentos` do pedido:
 * - `texto_livre` → normaliza o texto já gravado (fonte única do formulário);
 * - `pdf|docx|txt` → lê o arquivo em disco pela CHAVE LÓGICA
 *   `caminhoArmazenamento` (resolvida pelo mesmo padrão de
 *   `caminhoFisicoDaChave` de `VitrinePedidosService` — confinado a
 *   `VITRINE_DOCUMENTOS_DIR`, guarda anti path-traversal), extrai com
 *   `extractTextFromFile` de `@biblioteca-global/file-extract` (pdf-parse/
 *   mammoth — nenhuma dependência externa nova) e grava o resultado em
 *   `documentos.textoExtraido`.
 *
 * Garantias:
 * - banco resolvido 100% server-side reutilizando
 *   `VitrinePublicaService.obterDbProjeto()` (slug fixo → CORE_DB →
 *   ProjectDbFactory; nunca do payload — o serviço recebe apenas o pedidoId);
 * - SELECT/UPDATE estritamente filtrados por `pedido_id` (isolamento entre
 *   clientes); o UPDATE ainda repete `pedido_id` na WHERE como cinto-e-
 *   suspensórios; `pedidos` não é tocada em nenhum caminho (pagamento nunca
 *   é revertido nem o status alterado pelo ingest);
 * - falha limpa POR ARQUIVO: corrompido, ilegível, ausente, timeout ou
 *   `ok:false` do ExtractResult viram `logger.error` contextualizado
 *   (pedidoId/documentoId/nomeOriginal/classe do erro) e o loop continua;
 *   `processarPedido` nunca lança;
 * - idempotente: UPDATE puro — reexecução sobrescreve `textoExtraido`;
 * - `textoExtraido` jamais sai pela API pública (allow-list do
 *   acompanhamento) nem pelo CRUD (write-only/fluxo no escopo vitrine-ia).
 *
 * Normalização (`normalizarTexto`): CRLF/CR → LF, colapso de espaços/
 * tabulações consecutivos, colapso de 3+ quebras de linha em 2, trim das
 * pontas e truncamento em `VITRINE_INGEST_MAX_CARACTERES` (com log). Extração
 * por arquivo é limitada por `VITRINE_INGEST_TIMEOUT_MS` (Promise.race — o
 * pdf-parse é síncrono por dentro e não respeita AbortSignal).
 */
import { Inject, Injectable, Logger } from "@nestjs/common"
import { readFile } from "node:fs/promises"
import { resolve, sep } from "node:path"
import { and, eq } from "drizzle-orm"
import { extractTextFromFile, type ExtractResult } from "@biblioteca-global/file-extract"
import { documentos } from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { EnvService } from "../../config/env.service"
import type { ProjetoDb } from "../crud/project-db.factory"

/**
 * Token do resolvedor de banco do projeto da vitrine. O default (módulo) é um
 * proxy LAZY para `VitrinePublicaService.obterDbProjeto()` — mantém a
 * dependência 100% no método canônico (slug → CORE_DB → ProjectDbFactory,
 * cache de projeto incluso) sem importar `VitrinePublicaModule` (a direção do
 * grafo é vitrine-publica → vitrine-ingest; ver `vitrine-ingest.module.ts`).
 */
export const VITRINE_INGEST_DB = Symbol("VITRINE_INGEST_DB")

export interface VitrineIngestDb {
  obterDbProjeto(): Promise<ProjetoDb>
}

/** Linha mínima de `documentos` necessária ao ingest. */
interface LinhaDocumento {
  id: number
  nomeOriginal: string | null
  mimeType: string | null
  caminhoArmazenamento: string | null
  tipoConteudo: "pdf" | "docx" | "txt" | "texto_livre"
  textoExtraido: string | null
}

/** Erro dedicado para extractions que excederam `VITRINE_INGEST_TIMEOUT_MS`. */
export class IngestTimeoutError extends Error {
  constructor(mensagem: string) {
    super(mensagem)
    this.name = "IngestTimeoutError"
  }
}

/**
 * Normaliza texto extraído para consumo do treinamento do agente:
 * CRLF/CR → LF, colapso de espaços/tabulações consecutivos em um único
 * espaço, colapso de 3+ quebras de linha em 2, trim das pontas e truncamento
 * no limite de CARACTERES (code points — nunca corta surrogate par).
 * Função pura; o log de truncamento é do serviço.
 */
export function normalizarTexto(
  bruto: string,
  limiteCaracteres: number,
): { texto: string; truncado: boolean } {
  let texto = bruto
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  const truncado = Array.from(texto).length > limiteCaracteres
  if (truncado) {
    texto = Array.from(texto).slice(0, limiteCaracteres).join("")
  }
  return { texto, truncado }
}

function classeDoErro(erro: unknown): string {
  return erro instanceof Error ? erro.name : typeof erro
}

@Injectable()
export class VitrineIngestService {
  private readonly logger = new Logger(VitrineIngestService.name)

  constructor(
    private readonly env: EnvService,
    @Inject(VITRINE_INGEST_DB) private readonly resolutorDb: VitrineIngestDb,
  ) {}

  /**
   * Processa TODOS os documentos de um pedido. Nunca lança (fire-and-forget
   * seguro): falha de resolução do banco/listagem é logada e aborta a corrida
   * (sem efeito em pedidos), falha de um documento nunca bloqueia os demais.
   */
  async processarPedido(pedidoId: number): Promise<void> {
    if (!Number.isInteger(pedidoId) || pedidoId <= 0) {
      this.logger.error(`Ingest ignorado: pedidoId inválido (${String(pedidoId)})`)
      return
    }
    let db: ProjetoDb
    try {
      db = await this.resolutorDb.obterDbProjeto()
    } catch (erro) {
      this.logger.error(
        `Ingest do pedido ${pedidoId} falhou ao resolver o banco do projeto: ${classeDoErro(erro)}`,
      )
      return
    }

    let linhas: LinhaDocumento[]
    try {
      // Segregação por cliente: SELECT estritamente WHERE pedido_id = ?
      linhas = (await db
        .select({
          id: documentos.id,
          nomeOriginal: documentos.nomeOriginal,
          mimeType: documentos.mimeType,
          caminhoArmazenamento: documentos.caminhoArmazenamento,
          tipoConteudo: documentos.tipoConteudo,
          textoExtraido: documentos.textoExtraido,
        })
        .from(documentos)
        .where(eq(documentos.pedidoId, pedidoId))) as LinhaDocumento[]
    } catch (erro) {
      this.logger.error(
        `Ingest do pedido ${pedidoId} falhou ao listar documentos: ${classeDoErro(erro)}`,
      )
      return
    }

    for (const linha of linhas) {
      try {
        await this.processarDocumento(pedidoId, db, linha)
      } catch (erro) {
        // Falha limpa POR ARQUIVO — loga contexto e segue para os demais.
        this.logger.error(
          `Ingest: falha no documento ${String(linha.id)} do pedido ${pedidoId} ` +
            `(nome "${String(linha.nomeOriginal ?? "")}", tipo ${linha.tipoConteudo}): ` +
            `${classeDoErro(erro)}: ${erro instanceof Error ? erro.message : String(erro)}`,
        )
      }
    }
  }

  /** Extrai/normaliza o texto de um documento e grava em textoExtraido. */
  private async processarDocumento(
    pedidoId: number,
    db: ProjetoDb,
    linha: LinhaDocumento,
  ): Promise<void> {
    const limite = this.env.vitrineIngestMaxCaracteres
    let bruto: string

    if (linha.tipoConteudo === "texto_livre") {
      // Texto já está gravado no banco (fonte única do formulário) — o ingest
      // apenas o normaliza para o formato canônico de treinamento.
      if (typeof linha.textoExtraido !== "string" || linha.textoExtraido === "") {
        throw new Error("Documento texto_livre sem texto gravado")
      }
      bruto = linha.textoExtraido
    } else {
      const chave = linha.caminhoArmazenamento
      if (typeof chave !== "string" || chave === "") {
        throw new Error("Documento sem chave de armazenamento")
      }
      const caminho = this.caminhoFisicoDaChave(chave)
      const dados = await readFile(caminho)
      const resultado = await this.comTimeout(
        () =>
          this.extrairTextoDeArquivo({
            name: linha.nomeOriginal ?? chave,
            mime: linha.mimeType ?? undefined,
            data: dados,
          }),
        this.env.vitrineIngestTimeoutMs,
        `extração do documento ${String(linha.id)}`,
      )
      if (!resultado.ok) {
        throw new Error(
          `Extração recusada (${resultado.kind}): ${resultado.message ?? "sem texto extraível"}`,
        )
      }
      bruto = resultado.text
    }

    const { texto, truncado } = normalizarTexto(bruto, limite)
    if (truncado) {
      this.logger.warn(
        `Ingest: documento ${String(linha.id)} do pedido ${pedidoId} truncado para ` +
          `${limite} caracteres (VITRINE_INGEST_MAX_CARACTERES)`,
      )
    }

    // Idempotente: UPDATE puro — reexecução sobrescreve. WHERE carrega
    // pedido_id junto com id (isolamento defensivo em duas camadas).
    await db
      .update(documentos)
      .set({ textoExtraido: texto })
      .where(and(eq(documentos.id, linha.id), eq(documentos.pedidoId, pedidoId)))
  }

  /**
   * Seam de extração (testável/injetável por spy): delega ao extrator
   * canônico da biblioteca — nenhum parser é reimplementado aqui.
   */
  protected async extrairTextoDeArquivo(input: {
    name: string
    mime?: string
    data: Uint8Array
  }): Promise<ExtractResult> {
    return extractTextFromFile(input)
  }

  /**
   * Resolve o caminho físico da chave lógica DENTRO do VITRINE_DOCUMENTOS_DIR
   * — mesmo padrão `caminhoFisicoDaChave` de `VitrinePedidosService` (a chave
   * vem do banco, nunca do payload, mas a guarda anti-traversal é mantida:
   * linha adulterada fora do diretório jamais é lida).
   */
  private caminhoFisicoDaChave(chaveArmazenamento: string): string {
    const diretorio = resolve(this.env.vitrineDocumentosDir)
    const caminho = resolve(diretorio, ...chaveArmazenamento.split("/"))
    if (caminho !== diretorio && !caminho.startsWith(diretorio + sep)) {
      throw new Error("Chave de armazenamento fora do diretório de documentos")
    }
    return caminho
  }

  /** Promise.race com timer unref'd — pdf-parse não respeita AbortSignal. */
  private async comTimeout<T>(
    execucao: () => Promise<T>,
    ms: number,
    descricao: string,
  ): Promise<T> {
    let temporizador: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        execucao(),
        new Promise<never>((_, recusa) => {
          temporizador = setTimeout(
            () => recusa(new IngestTimeoutError(`${descricao} excedeu ${ms}ms`)),
            ms,
          )
          temporizador.unref?.()
        }),
      ])
    } finally {
      if (temporizador) clearTimeout(temporizador)
    }
  }
}
