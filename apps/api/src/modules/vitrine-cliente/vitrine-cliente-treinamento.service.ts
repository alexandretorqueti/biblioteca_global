/**
 * VitrineClienteTreinamentoService — tela "Treinamento" do cliente da vitrine
 * (tarefa "Ambiente Administrativo do Cliente" — subtarefa 4).
 *
 * Regras (contrato da subtarefa):
 * - Pedido SEMPRE resolvido server-side via `VitrineClienteService.listarMeusPedidos`
 *   (sub do token + e-mail do core) — `pedidoId` nunca vem do payload; o
 *   cliente A jamais lista nem injeta treinamento no agente do cliente B;
 * - Conteúdo é a fonte da recomposição: `.txt` é lido do buffer e normalizado
 *   com a MESMA normalização do vitrine-ingest; o arquivo físico é gravado por
 *   cópia sob `VITRINE_DOCUMENTOS_DIR` com chave LÓGICA
 *   `treinamento/{uuid}/{uuid}.txt` (padrão `pedido/...` do vitrine-pedidos —
 *   o caminho físico nunca sai, com guarda anti-traversal);
 * - Upload aceita SOMENTE .txt: extensão do nome sanitizado + MIME declarado
 *   (quando presente, `text/*`) + tamanho máximo via env
 *   (`VITRINE_UPLOAD_MAX_BYTES`, também aplicado pelo interceptor multer);
 * - Após persistir, fire-and-forget: recompor o contexto estendendo
 *   `comporArquivosContexto` (seção `## Treinamento do cliente` no MEMORY.md,
 *   depois dos documentos, truncamento `ARQUIVO_CONTEXTO_MAX`) e
 *   `escreverArquivosContexto` do provisionamento; `statusSync` por item
 *   ('sincronizado' no push OK, 'falha' em qualquer erro — nunca derruba a
 *   resposta do POST). A recomposição é PURA: remontada integral, reexecução
 *   nunca duplica a seção. `POST sincronizar` é o retry AGRADADO da mesma
 *   recomposição.
 */
import { randomUUID } from "node:crypto"
import { mkdir, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, extname, resolve, sep } from "node:path"
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common"
import { eq, inArray } from "drizzle-orm"
import { VITRINE_TEXTO_LIVRE_MAX_CHARS, type PersonalidadeResponseV1 } from "@biblioteca-global/shared"
import {
  agentesProvisionados,
  documentos,
  pedidos,
  planos,
  treinamentosCliente,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { EnvService } from "../../config/env.service"
import { normalizarTexto } from "../vitrine-ingest/vitrine-ingest.service"
import type { ArquivoVitrineMultipart } from "../vitrine-publica/vitrine-pedidos.service"
import {
  comporArquivosContexto,
  type DocumentoParaContexto,
  type PedidoParaContexto,
  type TreinamentoParaContexto,
} from "../vitrine-provisionamento/provisionamento.contexto"
import { VitrineProvisionamentoService } from "../vitrine-provisionamento/provisionamento.service"
import { VitrinePublicaService } from "../vitrine-publica/vitrine-publica.service"
import { VitrineClienteService, type VitrineClienteMePedido } from "./vitrine-cliente.service"

export type VitrineTreinamentoTipoConteudo = "texto_livre" | "txt"
export type VitrineTreinamentoStatusSync = "pendente" | "sincronizado" | "falha"

/** Item projetado para o cliente (conteúdo incluído — é dado do próprio cliente). */
export interface VitrineClienteTreinamentoItem {
  id: number
  pedidoId: number
  tipoConteudo: VitrineTreinamentoTipoConteudo
  conteudo: string
  nomeOriginal: string | null
  statusSync: VitrineTreinamentoStatusSync
  createdAt: string
}

export interface VitrineClienteTreinamentoResposta {
  itens: VitrineClienteTreinamentoItem[]
}

/**
 * Mensagem única de rejeição de upload (whitelist .txt). Nunca cita MIME
 * binário como aceitável — a extensão É o contrato.
 */
const MENSAGEM_TXT_ONLY =
  "Tipo de arquivo não permitido. Aceito: TXT (texto puro, extensão .txt)."

/** Máximo aceito no POST de texto livre (mesma constante do contrato de pedidos). */
const MAX_CARACTERES_TEXTO_LIVRE = VITRINE_TEXTO_LIVRE_MAX_CHARS

/**
 * Sanitiza o nome enviado: `basename` elimina path traversal
 * (`../../etc/x` → `x`) e caracteres fora do conjunto seguro viram `_`
 * — mesma regra de `vitrine-pedidos`/anexos (o nome volta ao cliente e vira
 * rótulo no MEMORY.md).
 */
function nomeArquivoSeguro(nomeOriginal: string): string {
  const semCaminho = basename((nomeOriginal ?? "").replace(/\\/g, "/"))
  const sanitizado = semCaminho.replace(/[^a-zA-Z0-9._-]/g, "_")
  return (sanitizado.length > 0 ? sanitizado : "arquivo").slice(0, 255)
}

function extensaoDe(nomeSanitizado: string): string {
  return extname(nomeSanitizado).replace(/^\./, "").toLowerCase()
}

@Injectable()
export class VitrineClienteTreinamentoService {
  private readonly logger = new Logger(VitrineClienteTreinamentoService.name)

  /**
   * Cadeia das recomposições fire-and-forget (sequenciais por agendamento).
   * Pública para observabilidade/testes — nunca é aguardada pela request;
   * falhas ficam registradas em `statusSync` + log, jamais viram rejeição do
   * POST que já persistiu o item.
   */
  filaRecomposicao: Promise<void> = Promise.resolve()

  constructor(
    private readonly vitrinePublica: VitrinePublicaService,
    private readonly clienteService: VitrineClienteService,
    private readonly provisionamento: VitrineProvisionamentoService,
    private readonly env: EnvService,
  ) {}

  // ==========================================================================
  // GET /api/vitrine/cliente/treinamentos
  // ==========================================================================

  /** Lista os itens dos MEUS pedidos (resolvidos server-side; sem pedido → vazio). */
  async listar(usuarioId: number, emailUsuario: string | null): Promise<VitrineClienteTreinamentoResposta> {
    const meus = await this.clienteService.listarMeusPedidos(usuarioId, emailUsuario)
    if (meus.pedidos.length === 0) return { itens: [] }
    const db = await this.vitrinePublica.obterDbProjeto()
    const linhas = await db
      .select({
        id: treinamentosCliente.id,
        pedidoId: treinamentosCliente.pedidoId,
        tipoConteudo: treinamentosCliente.tipoConteudo,
        conteudo: treinamentosCliente.conteudo,
        nomeOriginal: treinamentosCliente.nomeOriginal,
        statusSync: treinamentosCliente.statusSync,
        createdAt: treinamentosCliente.createdAt,
      })
      .from(treinamentosCliente)
      .where(inArray(treinamentosCliente.pedidoId, meus.pedidos.map((p) => p.pedidoId)))
    const itens = linhas
      .map((linha) => ({
        id: Number(linha.id),
        pedidoId: Number(linha.pedidoId),
        tipoConteudo: linha.tipoConteudo as VitrineTreinamentoTipoConteudo,
        conteudo: String(linha.conteudo ?? ""),
        nomeOriginal: linha.nomeOriginal == null ? null : String(linha.nomeOriginal),
        statusSync: linha.statusSync as VitrineTreinamentoStatusSync,
        createdAt:
          linha.createdAt instanceof Date
            ? linha.createdAt.toISOString()
            : String(linha.createdAt ?? ""),
      }))
      .sort((a, b) => b.id - a.id)
    return { itens }
  }

  // ==========================================================================
  // POST /api/vitrine/cliente/treinamentos (texto livre)
  // ==========================================================================

  /**
   * Persiste item `texto_livre` (um por pedido meu) e agenda a recomposição.
   * O corpo só pode carregar `conteudo` — qualquer `pedidoId` enviado é
   * ignorado por construção (nunca lido).
   */
  async criarTexto(
    usuarioId: number,
    emailUsuario: string | null,
    corpo: unknown,
  ): Promise<VitrineClienteTreinamentoResposta> {
    const campo =
      typeof corpo === "object" && corpo !== null
        ? (corpo as { conteudo?: unknown }).conteudo
        : undefined
    if (typeof campo !== "string") {
      throw new BadRequestException("Campo 'conteudo' (texto) é obrigatório.")
    }
    if (Array.from(campo).length > MAX_CARACTERES_TEXTO_LIVRE) {
      throw new BadRequestException(
        `Texto excede o máximo de ${MAX_CARACTERES_TEXTO_LIVRE} caracteres.`,
      )
    }
    const { texto } = normalizarTexto(campo, this.env.vitrineIngestMaxCaracteres)
    if (!texto) {
      throw new BadRequestException("O treinamento não pode ser texto vazio.")
    }

    const meus = await this.resolverMeusPedidos(usuarioId, emailUsuario)
    const db = await this.vitrinePublica.obterDbProjeto()
    for (const pedido of meus) {
      await db
        .insert(treinamentosCliente)
        .values({
          pedidoId: pedido.pedidoId,
          tipoConteudo: "texto_livre",
          conteudo: texto,
          nomeOriginal: null,
          caminhoArmazenamento: null,
          statusSync: "pendente",
        })
    }
    this.agendarRecomposicao(meus)
    return this.listar(usuarioId, emailUsuario)
  }

  // ==========================================================================
  // POST /api/vitrine/cliente/treinamentos/upload (multipart .txt)
  // ==========================================================================

  /**
   * Upload de UM arquivo .txt: valida extensão + MIME declarado + tamanho
   * (env), grava confinado a `VITRINE_DOCUMENTOS_DIR` com chave lógica e
   * persiste o texto normalizado (fonte da recomposição). Rejeições são 4xx
   * server-side mesmo com MIME forjado — nada depende do cliente.
   */
  async criarUpload(
    usuarioId: number,
    emailUsuario: string | null,
    arquivo: ArquivoVitrineMultipart | undefined,
  ): Promise<VitrineClienteTreinamentoResposta> {
    const aceito = this.validarUpload(arquivo)
    // Resolução do pedido ANTES de tocar no disco (sem pedido → sem órfão).
    const meus = await this.resolverMeusPedidos(usuarioId, emailUsuario)

    const chaveArmazenamento = `treinamento/${randomUUID()}/${randomUUID()}.txt`
    const caminhoFisico = this.caminhoFisicoDaChave(chaveArmazenamento)
    await mkdir(dirname(caminhoFisico), { recursive: true })
    try {
      // "wx": nunca sobrescreve (a chave tem uuid; colisão é inaceitável).
      await writeFile(caminhoFisico, aceito.buffer, { flag: "wx" })
      const db = await this.vitrinePublica.obterDbProjeto()
      for (const pedido of meus) {
        await db
          .insert(treinamentosCliente)
          .values({
            pedidoId: pedido.pedidoId,
            tipoConteudo: "txt",
            conteudo: aceito.texto,
            nomeOriginal: aceito.nomeOriginal,
            caminhoArmazenamento: chaveArmazenamento,
            statusSync: "pendente",
          })
      }
    } catch (erro) {
      await unlink(caminhoFisico).catch(() => undefined)
      if (erro instanceof BadRequestException) throw erro
      this.logger.error(`Falha ao gravar treinamento em disco: ${String(erro)}`)
      throw new BadRequestException(
        "Falha ao armazenar o arquivo no servidor. Tente novamente.",
      )
    }
    this.agendarRecomposicao(meus)
    return this.listar(usuarioId, emailUsuario)
  }

  // ==========================================================================
  // POST /api/vitrine/cliente/treinamentos/sincronizar (retry)
  // ==========================================================================

  /**
   * Retry AGRADADO: recompor e empurrar por pedido meu, aguardando o resultado
   * (status 'sincronizado'/'falha' já refletidos na resposta). Idempotente por
   * construção — a recomposição é pura e nunca duplica a seção.
   */
  async sincronizar(
    usuarioId: number,
    emailUsuario: string | null,
  ): Promise<VitrineClienteTreinamentoResposta> {
    const meus = await this.resolverMeusPedidos(usuarioId, emailUsuario)
    for (const pedido of meus) {
      await this.recompor(pedido)
    }
    return this.listar(usuarioId, emailUsuario)
  }

  // ==========================================================================
  // Internos
  // ==========================================================================

  /** Pedidos do usuário (404 quando nenhum — mesmo contrato da tela Meus Dados). */
  private async resolverMeusPedidos(
    usuarioId: number,
    emailUsuario: string | null,
  ): Promise<VitrineClienteMePedido[]> {
    const meus = await this.clienteService.listarMeusPedidos(usuarioId, emailUsuario)
    if (meus.pedidos.length === 0) {
      throw new NotFoundException(
        "Nenhum pedido entregue vinculado ao seu usuário — o treinamento fica disponível após a entrega do agente.",
      )
    }
    return meus.pedidos
  }

  /** Validações server-side do upload (4xx com mensagem citando o máximo). */
  private validarUpload(
    arquivo: ArquivoVitrineMultipart | undefined,
  ): { nomeOriginal: string; buffer: Buffer; texto: string } {
    if (!arquivo || !arquivo.buffer) {
      throw new BadRequestException(
        "Arquivo recebido sem conteúdo — reenvie o campo 'arquivo' em multipart/form-data.",
      )
    }
    const maxBytes = this.env.vitrineUploadMaxBytes
    if (
      typeof arquivo.size === "number" &&
      arquivo.size > maxBytes
    ) {
      throw new BadRequestException(
        `Arquivo excede o limite de ${maxBytes} bytes (máximo permitido por arquivo).`,
      )
    }
    const nomeOriginal = nomeArquivoSeguro(arquivo.originalname ?? arquivo.filename ?? "")
    if (extensaoDe(nomeOriginal) !== "txt") {
      throw new BadRequestException(MENSAGEM_TXT_ONLY)
    }
    if (arquivo.buffer.length === 0) {
      throw new BadRequestException(`Arquivo "${nomeOriginal}" está vazio.`)
    }
    const mime = (arquivo.mimetype ?? "").trim().toLowerCase()
    // MIME forjado (ex.: application/pdf num ".txt") é rejeitado — txt exige
    // `text/*` quando declarado (mesma defesa dupla do vitrine-pedidos).
    if (mime !== "" && !mime.startsWith("text/")) {
      throw new BadRequestException(MENSAGEM_TXT_ONLY)
    }
    const { texto } = normalizarTexto(
      arquivo.buffer.toString("utf8"),
      this.env.vitrineIngestMaxCaracteres,
    )
    if (!texto) {
      throw new BadRequestException(`Arquivo "${nomeOriginal}" não contém texto.`)
    }
    return { nomeOriginal, buffer: arquivo.buffer, texto }
  }

  /**
   * Resolve o caminho físico da chave lógica DENTRO do VITRINE_DOCUMENTOS_DIR
   * (guarda contra escape — padrão vitrine-pedidos; a chave é gerada por nós).
   */
  private caminhoFisicoDaChave(chaveArmazenamento: string): string {
    const diretorio = resolve(this.env.vitrineDocumentosDir)
    const caminho = resolve(diretorio, ...chaveArmazenamento.split("/"))
    if (caminho !== diretorio && !caminho.startsWith(diretorio + sep)) {
      throw new BadRequestException("Chave de armazenamento inválida.")
    }
    return caminho
  }

  /** Fire-and-forget: agenda a recomposição na cadeia serial do serviço. */
  private agendarRecomposicao(meus: VitrineClienteMePedido[]): void {
    this.filaRecomposicao = this.filaRecomposicao
      .then(async () => {
        for (const pedido of meus) {
          await this.recompor(pedido)
        }
      })
      .catch((erro: unknown) => {
        // recompor() nunca lança; proteção extra da cadeia.
        this.logger.error(`Fila de recomposição de treinamento: ${String(erro)}`)
      })
  }

  /**
   * Recomposição de UM pedido: lê treinamento+pedido+documentos+agente do
   * banco, remonta os 5 arquivos do zero (pureza ⇒ idempotência) e empurra ao
   * console. Sucesso → `status_sync='sincronizado'` nos itens considerados;
   * qualquer falha (leitura, contrato, console) → `'falha'` + log. Nunca lança.
   */
  private async recompor(pedido: VitrineClienteMePedido): Promise<void> {
    const db = await this.vitrinePublica.obterDbProjeto()
    let idsItens: number[] = []
    try {
      const linhasTreinamento = await db
        .select({
          id: treinamentosCliente.id,
          tipoConteudo: treinamentosCliente.tipoConteudo,
          nomeOriginal: treinamentosCliente.nomeOriginal,
          conteudo: treinamentosCliente.conteudo,
        })
        .from(treinamentosCliente)
        .where(eq(treinamentosCliente.pedidoId, pedido.pedidoId))
      const treinamentos: TreinamentoParaContexto[] = linhasTreinamento.map((linha) => ({
        id: Number(linha.id),
        tipoConteudo: linha.tipoConteudo as TreinamentoParaContexto["tipoConteudo"],
        nomeOriginal: linha.nomeOriginal == null ? null : String(linha.nomeOriginal),
        conteudo: linha.conteudo == null ? null : String(linha.conteudo),
      }))
      idsItens = treinamentos.map((item) => item.id)
      if (treinamentos.length === 0) return

      const linhasAgente = await db
        .select({
          openclawAgenteId: agentesProvisionados.openclawAgenteId,
          personalidade: agentesProvisionados.personalidade,
        })
        .from(agentesProvisionados)
        .where(eq(agentesProvisionados.pedidoId, pedido.pedidoId))
        .limit(1)
      const agente = linhasAgente[0]
      const agentId =
        typeof agente?.openclawAgenteId === "string" && agente.openclawAgenteId.trim() !== ""
          ? agente.openclawAgenteId
          : pedido.agente?.openclawAgenteId
      const personalidade = (agente?.personalidade ?? null) as PersonalidadeResponseV1 | null
      if (!agentId || !personalidade) {
        throw new Error(`agente do pedido ${pedido.pedidoId} indisponível para escrita de contexto`)
      }

      const linhasPedido = await db
        .select({
          id: pedidos.id,
          nomeNegocio: pedidos.nomeNegocio,
          nomeContato: pedidos.nomeContato,
          email: pedidos.email,
          telefone: pedidos.telefone,
          informacoesNegocio: pedidos.informacoesNegocio,
          ciclo: pedidos.ciclo,
          // task-p16-1254: recomposição mantém o nome escolhido pelo cliente
          // (sem isso, o próximo treinamento reverteria para o nome forjado).
          nomeAgente: pedidos.nomeAgente,
          planoNome: planos.nome,
        })
        .from(pedidos)
        .leftJoin(planos, eq(planos.id, pedidos.planoId))
        .where(eq(pedidos.id, pedido.pedidoId))
        .limit(1)
      const linhaPedido = linhasPedido[0]
      if (!linhaPedido) throw new Error(`pedido ${pedido.pedidoId} não encontrado`)
      const pedidoContexto: PedidoParaContexto = {
        id: Number(linhaPedido.id),
        nomeNegocio: String(linhaPedido.nomeNegocio),
        nomeContato: String(linhaPedido.nomeContato ?? ""),
        email: String(linhaPedido.email ?? ""),
        telefone: String(linhaPedido.telefone ?? ""),
        informacoesNegocio:
          linhaPedido.informacoesNegocio == null ? null : String(linhaPedido.informacoesNegocio),
        ciclo: linhaPedido.ciclo as PedidoParaContexto["ciclo"],
        planoNome: linhaPedido.planoNome == null ? "plano" : String(linhaPedido.planoNome),
        nomeAgente: linhaPedido.nomeAgente == null ? null : String(linhaPedido.nomeAgente),
      }

      const linhasDocumentos = await db
        .select({
          id: documentos.id,
          nomeOriginal: documentos.nomeOriginal,
          tipoConteudo: documentos.tipoConteudo,
          textoExtraido: documentos.textoExtraido,
        })
        .from(documentos)
        .where(eq(documentos.pedidoId, pedido.pedidoId))
      const documentosContexto: DocumentoParaContexto[] = linhasDocumentos.map((linha) => ({
        id: Number(linha.id),
        nomeOriginal: linha.nomeOriginal == null ? null : String(linha.nomeOriginal),
        tipoConteudo: linha.tipoConteudo as DocumentoParaContexto["tipoConteudo"],
        textoExtraido: linha.textoExtraido == null ? null : String(linha.textoExtraido),
      }))

      const { arquivos } = comporArquivosContexto({
        personalidade,
        pedido: pedidoContexto,
        documentos: documentosContexto,
        treinamentos,
      })
      await this.provisionamento.escreverArquivosContexto({ agentId, arquivos })
      await db
        .update(treinamentosCliente)
        .set({ statusSync: "sincronizado" })
        .where(inArray(treinamentosCliente.id, idsItens))
    } catch (erro) {
      this.logger.error(
        `Recomposição de treinamento falhou para o pedido ${pedido.pedidoId}: ${
          erro instanceof Error ? erro.message : String(erro)
        }`,
      )
      if (idsItens.length > 0) {
        await db
          .update(treinamentosCliente)
          .set({ statusSync: "falha" })
          .where(inArray(treinamentosCliente.id, idsItens))
          .catch(() => undefined)
      }
    }
  }
}
