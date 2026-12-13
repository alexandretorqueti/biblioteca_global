/**
 * VitrinePedidosService — backend público do autoatendimento da vitrine
 * (vitrine-ia — macro #10, posição 3/11 — subtarefa 1; REQ-F-004/REQ-F-015).
 *
 * POST (criação): o pedido nasce SEMPRE `status = 'criado'` — nada do
 * payload seleciona projeto, tabela, planoId ou status:
 * - `dados` (JSON do multipart) valida no contrato strict
 *   `vitrinePedidoDadosSchema` (obrigatórios, e-mail, telefone pela regra da
 *   plataforma `isValidBrPhone`, maxLengths do schema.ts, ciclo,
 *   consentimentoLgpd literal true; chaves de fluxo/id/planoId reprovam);
 * - `plano` resolve POR NOME → planoId SOMENTE de plano ativo (400 se não
 *   existe/inativo) — o backend é a fonte única;
 * - upload no padrão `gestao-tarefas-global-anexos`: arquivos em memória
 *   (multer) + whitelist extensão×MIME no service (pdf/docx/txt; fora da
 *   whitelist → 400) + limite de bytes `VITRINE_UPLOAD_MAX_BYTES` (400
 *   citando o máximo) + gravação em disco sob `VITRINE_DOCUMENTOS_DIR` com
 *   chave LÓGICA `pedido/{uuid}/{uuid}.{ext}` — o caminho físico nunca sai
 *   do service;
 * - `textoLivre` não vazio vira documento `texto_livre` com o texto gravado
 *   no banco (fonte única), sem arquivo em disco;
 * - atômico: pedido + documentos na MESMA transação; em falha, os arquivos
 *   já gravados são removidos (nenhum pedido existe com documentos
 *   incompletos nem arquivo órfão);
 * - `token_acompanhamento` = 32 bytes criptograficamente aleatórios em hex
 *   (coluna unique) — única forma de acompanhar o pedido.
 *
 * GET (acompanhamento): somente o pedido do token (404 para token
 * inexistente/fora do formato — sem distinguir um caso do outro); resposta
 * por allow-list + parse strict `vitrinePedidoAcompanhamentoSchema`
 * (nenhum id, caminhoArmazenamento, textoExtraido, pagamentoId, linkAgente,
 * scriptEmbed). NÃO existe listagem pública de pedidos.
 *
 * Resolução do banco 100% server-side (slug fixo → CORE_DB →
 * ProjectDbFactory), reutilizando `VitrinePublicaService.obterDbProjeto`.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdir, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, extname, resolve, sep } from "node:path"
import { and, asc, eq, inArray } from "drizzle-orm"
import { ZodError } from "zod"
import {
  VITRINE_TOKEN_ACOMPANHAMENTO_REGEX,
  vitrineAssinaturaCancelarRespostaSchema,
  vitrineCheckoutRespostaSchema,
  vitrineCheckoutCupomPagoRespostaSchema,
  vitrineCupomCodigoSchema,
  vitrineCupomPlanoPrecosSchema,
  vitrineCupomSnapshotRegrasSchema,
  vitrinePedidoAcompanhamentoSchema,
  vitrinePedidoCriacaoRespostaSchema,
  vitrinePedidoDadosSchema,
  vitrinePedidoTextoLivreSchema,
  type VitrineAssinaturaCancelarResposta,
  type VitrineCheckoutResposta,
  type VitrineCheckoutCupomPagoResposta,
  type VitrineCupomMotivoValidacao,
  type VitrineCupomSnapshotRegras,
  type VitrinePedidoAcompanhamento,
  type VitrinePedidoCriacaoResposta,
  type VitrineDocumentoTipoConteudo,
} from "@biblioteca-global/shared"
import {
  alertasFalhas,
  cupons as cuponsTabela,
  cuponsUsos,
  documentos,
  pagamentosPedido,
  pedidos,
  planos as planosTable,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { EnvService } from "../../config/env.service"
import {
  PSP_BILLING_GATEWAY,
  type BillingCycle,
  type BillingPayment,
  type PspBillingGateway,
} from "../billing/psp-billing.gateway"
import { MercadoPagoApiError } from "../billing/mercado-pago.adapter"
import type { BillingAlertSender } from "../billing/billing-reconciler"
import { VitrinePublicaService, ehSlugDeTeste } from "./vitrine-publica.service"
import { VitrineIngestService } from "../vitrine-ingest/vitrine-ingest.service"
import {
  PROVISIONAMENTO_ALERTAS,
  VitrineProvisionamentoWorker,
} from "../vitrine-provisionamento/provisionamento.worker"
import { VitrinePedidosEmailService } from "./vitrine-pedidos-email.service"
import { VitrineAssinaturasInadimplenciaService } from "./vitrine-assinaturas-inadimplencia.service"
import {
  MENSAGENS_RECUSA_CUPOM,
  VITRINE_CUPOM_MENSAGEM_CORRIDA_ESGOTADO,
  VITRINE_CUPOM_MENSAGEM_VALIDO,
  VitrineCuponsService,
  type CupomRegistro,
  type ResultadoPlanoCupom,
} from "./vitrine-cupons.service"
import { VitrineCuponsCreditoService } from "./vitrine-cupons-credito.service"
import {
  VITRINE_MAX_ARQUIVOS_POR_PEDIDO,
  validarBaseUrlCheckoutVitrine,
} from "./vitrine-pedidos.constantes"

/**
 * Arquivo multipart do @nestjs/platform-express (multer memoryStorage).
 * Tipagem local proposital — padrão `gestao-tarefas-global-anexos` (sem
 * `@types/multer`, dependência nova proibida).
 */
export interface ArquivoVitrineMultipart {
  originalname?: string
  filename?: string
  mimetype?: string
  size?: number
  buffer?: Buffer
}

/** MIME canônico por extensão binária (validação extensão×MIME dupla defesa). */
const MIMES_BINARIOS_POR_EXTENSAO: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}

/** Extensões aceitas no formulário de conhecimento (ESPEC-CRUD §documentos). */
const EXTENSOES_PERMITIDAS = new Set<string>(["pdf", "docx", "txt"])

/**
 * Prefixo próprio do external_reference dos pedidos da vitrine — nunca colide
 * com o 'assinatura:' do billing do motor (o webhook da vitrine só processa
 * eventos com este prefixo).
 */
const VITRINE_EXTERNAL_REFERENCE_PREFIXO = "vitrine-pedido:"

/**
 * Soma meses a uma data com clamp de fim de mês (31/01 + 1 mês → 28/02 ou
 * 29/02). Usado no fallback determinístico de `proxima_cobranca` quando o PSP
 * não informa a data da próxima cobrança (tarefa 1268/S4). Exportado para o
 * lançamento manual do admin (tarefa 1268/S8 — R7) usar a MESMA regra de
 * ciclo do webhook/reconciler sem chamar o PSP.
 */
export function somarMeses(data: Date, meses: number): Date {
  const resultado = new Date(data.getTime())
  const dia = resultado.getUTCDate()
  resultado.setUTCDate(1)
  resultado.setUTCMonth(resultado.getUTCMonth() + meses)
  const ultimoDia = new Date(
    Date.UTC(resultado.getUTCFullYear(), resultado.getUTCMonth() + 1, 0),
  ).getUTCDate()
  resultado.setUTCDate(Math.min(dia, ultimoDia))
  return resultado
}

const MENSAGEM_TIPO_NAO_PERMITIDO =
  "Tipo de arquivo não permitido. Aceitos: PDF (application/pdf), " +
  "DOCX (documento Word) e TXT (texto puro)."

/**
 * Sanitiza o nome enviado: `basename` elimina path traversal
 * (`../../etc/x` → `x`) e caracteres fora do conjunto seguro viram `_`
 * (mesma regra do módulo de anexos — o nome volta ao cliente no
 * acompanhamento, então precisa ser inofensivo).
 */
function nomeArquivoSeguro(nomeOriginal: string): string {
  const semCaminho = basename((nomeOriginal ?? "").replace(/\\/g, "/"))
  const sanitizado = semCaminho.replace(/[^a-zA-Z0-9._-]/g, "_")
  return (sanitizado.length > 0 ? sanitizado : "arquivo").slice(0, 255)
}

/** Resultado da validação de um arquivo aceito (pronto para gravar). */
interface ArquivoAceito {
  nomeOriginal: string
  mimeType: string
  tipoConteudo: VitrineDocumentoTipoConteudo
  buffer: Buffer
}

/**
 * Whitelist extensão×MIME no service (padrão anexos): extensão do nome
 * sanitizado define o tipo; MIME declarado, quando presente, precisa
 * conferir (binários exigem o MIME exato; txt exige `text/*`).
 */
function validarArquivo(arquivo: ArquivoVitrineMultipart): ArquivoAceito {
  if (!arquivo || !arquivo.buffer) {
    throw new BadRequestException(
      "Arquivo recebido sem conteúdo — reenvie o campo 'arquivos' em multipart/form-data.",
    )
  }
  const nomeOriginal = nomeArquivoSeguro(arquivo.originalname ?? arquivo.filename ?? "")
  const extensao = extname(nomeOriginal).replace(/^\./, "").toLowerCase()
  if (!EXTENSOES_PERMITIDAS.has(extensao)) {
    throw new BadRequestException(MENSAGEM_TIPO_NAO_PERMITIDO)
  }
  if (arquivo.buffer.length === 0) {
    throw new BadRequestException(`Arquivo "${nomeOriginal}" está vazio.`)
  }
  const mime = (arquivo.mimetype ?? "").trim().toLowerCase()
  let mimeType: string
  if (extensao === "txt") {
    if (mime !== "" && !mime.startsWith("text/")) {
      throw new BadRequestException(MENSAGEM_TIPO_NAO_PERMITIDO)
    }
    mimeType = mime !== "" ? mime : "text/plain"
  } else {
    const mimeBinario = MIMES_BINARIOS_POR_EXTENSAO[extensao]
    if (mime !== "" && mime !== mimeBinario) {
      throw new BadRequestException(MENSAGEM_TIPO_NAO_PERMITIDO)
    }
    mimeType = mimeBinario
  }
  return {
    nomeOriginal,
    mimeType,
    tipoConteudo: extensao as VitrineDocumentoTipoConteudo,
    buffer: arquivo.buffer,
  }
}

/** ZodError → mensagem clara (campo: motivo) para o 400 do cliente final. */
function descreverErrosZod(erro: ZodError): string {
  return erro.issues
    .slice(0, 5)
    .map((issue) => {
      // strict: chave não reconhecida (ex.: status/planoId no payload) —
      // o issue.carrega a lista em `keys` com path vazio no zod v4.
      const bruto = issue as unknown as { code?: string; keys?: string[] }
      if (bruto.code === "unrecognized_keys" && Array.isArray(bruto.keys)) {
        return `chave não permitida: ${bruto.keys.map((k) => `"${k}"`).join(", ")}`
      }
      return `${issue.path.join(".") || "payload"}: ${issue.message}`
    })
    .join("; ")
}

@Injectable()
export class VitrinePedidosService {
  private readonly logger = new Logger(VitrinePedidosService.name)

  constructor(
    private readonly vitrine: VitrinePublicaService,
    private readonly env: EnvService,
    @Inject(PSP_BILLING_GATEWAY) private readonly gateway: PspBillingGateway,
    // Ingest de conhecimento (macro #10, posição 6/11) — @Optional mantém a
    // construção em 3 args dos specs anteriores; em runtime o provider vem do
    // VitrineIngestModule importado pelo VitrinePublicaModule.
    @Optional()
    @Inject(VitrineIngestService)
    private readonly ingest?: VitrineIngestService,
    // Worker de provisionamento (macro #10, posição 7/11 — subtarefa 2) —
    // @Optional mantém a construção em 3/4 args dos specs anteriores; em
    // runtime o provider vem do VitrineProvisionamentoModule importado pelo
    // VitrinePublicaModule.
    @Optional()
    @Inject(VitrineProvisionamentoWorker)
    private readonly provisionamento?: VitrineProvisionamentoWorker,
    // E-mails de pedido (tarefa 1158) — @Optional mantém a construção em
    // 3/4/5 args dos specs anteriores; em runtime o provider vem do
    // VitrinePedidosEmailModule importado pelo VitrinePublicaModule.
    @Optional()
    @Inject(VitrinePedidosEmailService)
    private readonly emails?: VitrinePedidosEmailService,
    // Alerta-Global do webhook (tarefa getPayment 401/403) — @Optional mantém
    // a construção em 3/4/5/6 args dos specs anteriores; em runtime o proxy
    // PROVISIONAMENTO_ALERTAS (exportado pelo VitrineProvisionamentoModule,
    // já importado) resolve o BILLING_ALERT_SENDER do billing.
    @Optional()
    @Inject(PROVISIONAMENTO_ALERTAS)
    private readonly alertas?: BillingAlertSender,
    // Máquina de estado da inadimplência (tarefa 1268/S6 — R5) — @Optional
    // mantém válidas as construções posicionais em 3..7 args dos specs
    // anteriores; em runtime o provider vem do próprio VitrinePublicaModule.
    // Uso aqui: reativação automática do atendente quando um lançamento
    // aprovado regulariza a assinatura (fire-and-forget — falha de console
    // Jamais atrapalha o lançamento; o ciclo S6 é o retry).
    @Optional()
    @Inject(VitrineAssinaturasInadimplenciaService)
    private readonly inadimplencia?: VitrineAssinaturasInadimplenciaService,
    // Motor de cupons (tarefa 1269/S2 — C3/C4) — @Optional mantém válidas as
    // construções posicionais em 3..8 args dos specs anteriores; em runtime o
    // provider vem do próprio VitrinePublicaModule. Sem ele um cupom digitado
    // é recusado como inválido e o pedido segue sem desconto — cupom jamais
    // bloqueia a compra.
    @Optional()
    @Inject(VitrineCuponsService)
    private readonly cupons?: VitrineCuponsService,
    // Créditos do dono do cupom (tarefa 1269/S3 — C5) — @Optional mantém
    // válidas as construções posicionais em 3..9 args dos specs anteriores;
    // em runtime o provider vem do próprio VitrinePublicaModule. Uso aqui:
    // geração na primeira transição paga (webhook e parcela-zero) e
    // cancelamento por estorno/chargeback reconfirmados no PSP.
    @Optional()
    @Inject(VitrineCuponsCreditoService)
    private readonly cuponsCredito?: VitrineCuponsCreditoService,
  ) {}

  // ==========================================================================
  // Criação (POST /api/vitrine/pedidos)
  // ==========================================================================

  /**
   * Cria o pedido `criado` com documentos: valida TUDO antes do primeiro
   * efeito, grava arquivos em disco (chave lógica por pedido) e persiste
   * pedido + documentos na MESMA transação. Em falha de persistência, os
   * arquivos gravados são removidos — o pedido só existe completo.
   */
  async criar(
    dadosBruto: unknown,
    textoLivreBruto: unknown,
    arquivosBrutos: readonly ArquivoVitrineMultipart[] | undefined,
  ): Promise<VitrinePedidoCriacaoResposta> {
    // 1) `dados` — JSON do multipart no contrato strict (chaves de fluxo
    //    como status/pagamentoId/linkAgente/scriptEmbed/id/planoId reprovam
    //    aqui, antes de qualquer efeito).
    const dados = this.parseDados(dadosBruto)

    // 2) texto livre (opcional; não vazio vira documento texto_livre).
    const textoLivre = this.parseTextoLivre(textoLivreBruto)

    // 3) arquivos: quantidade, whitelist extensão×MIME e limite de bytes.
    const arquivos = arquivosBrutos ?? []
    if (arquivos.length > VITRINE_MAX_ARQUIVOS_POR_PEDIDO) {
      throw new BadRequestException(
        `Máximo de ${VITRINE_MAX_ARQUIVOS_POR_PEDIDO} arquivos por pedido.`,
      )
    }
    const maxBytes = this.env.vitrineUploadMaxBytes
    const aceitos = arquivos.map(validarArquivo)
    for (const item of aceitos) {
      if (item.buffer.length > maxBytes) {
        throw new BadRequestException(
          `Arquivo "${item.nomeOriginal}" excede o limite de ${maxBytes} bytes ` +
            `(máximo permitido por arquivo).`,
        )
      }
    }

    // 4) plano por NOME → id SOMENTE de plano ativo (WHERE ativo no SQL —
    //    mesma invariantes do conteúdo público; fonte única server-side).
    const db = await this.vitrine.obterDbProjeto()
    const plano = (
      await db
        .select({
          id: planosTable.id,
          nome: planosTable.nome,
          planoProdutoSlug: planosTable.planoProdutoSlug,
        })
        .from(planosTable)
        .where(and(eq(planosTable.nome, dados.plano), eq(planosTable.ativo, true)))
        .limit(1)
    ).at(0)
    if (!plano) {
      throw new BadRequestException(
        `Plano "${dados.plano}" não está disponível. Selecione um plano ativo.`,
      )
    }

    // 4b) Cupom digitado no formulário (tarefa 1269/S2 — C3/C4). A avaliação
    //     usa as regras VIGENTES (ativo + validade + usos derivados +
    //     anti-abuso pelo canal de e-mail); toda recusa é apenas um outcome
    //     claro na resposta — o pedido segue sem desconto (a compra NUNCA é
    //     bloqueada por cupom inválido). O uso em si só é reservado na
    //     transação do passo 8, com snapshot congelado das regras.
    const codigoCupom = typeof dados.cupom === "string" ? dados.cupom.trim() : ""
    let reservaCupom: {
      registro: CupomRegistro
      snapshot: VitrineCupomSnapshotRegras
      valorPrevistoCentavos: number
    } | null = null
    let outcomeCupom: {
      aplicado: boolean
      motivo: VitrineCupomMotivoValidacao
      mensagem: string
    } | null = null
    if (codigoCupom !== "") {
      const avaliacao = this.cupons
        ? await this.cupons.avaliar({ codigo: codigoCupom, email: dados.email })
        : {
            motivo: "invalido" as const,
            mensagem: MENSAGENS_RECUSA_CUPOM.invalido,
          }
      if (avaliacao.motivo !== "valido") {
        outcomeCupom = {
          aplicado: false,
          motivo: avaliacao.motivo,
          mensagem: avaliacao.mensagem,
        }
      } else {
        // Valor descontado PREVISTO sobre a base core (pricing-ssot). Base
        // irresolvível (sem vínculo/slug de teste/inativo) → previsto 0: o
        // checkout recalcula o efetivo pelo snapshot e persiste o plano.
        const base = await this.baseDoPlanoEmCentavos(
          typeof plano.planoProdutoSlug === "string" && plano.planoProdutoSlug !== ""
            ? plano.planoProdutoSlug
            : null,
        )
        const previsto =
          base === null
            ? 0
            : this.cupons!.calcularPlano({
                base,
                ciclo: dados.ciclo === "anual" ? "anual" : "mensal",
                snapshot: avaliacao.snapshot,
              }).descontoTotalCentavos
        reservaCupom = {
          registro: avaliacao.registro,
          snapshot: avaliacao.snapshot,
          valorPrevistoCentavos: previsto,
        }
        outcomeCupom = {
          aplicado: true,
          motivo: "valido",
          mensagem: VITRINE_CUPOM_MENSAGEM_VALIDO,
        }
      }
    }

    // 5) token de acompanhamento — 32 bytes criptograficamente aleatórios.
    const tokenAcompanhamento = randomBytes(32).toString("hex")

    // 6) gravação em disco sob VITRINE_DOCUMENTOS_DIR com chave LÓGICA por
    //    pedido (`pedido/{uuid}/{uuid}.{ext}`) — o caminho físico nunca sai.
    const chavePedido = randomUUID()
    const caminhosEscritos: string[] = []
    const linhasDocumentos: Array<Record<string, unknown>> = []
    try {
      for (const item of aceitos) {
        const chaveArmazenamento = `pedido/${chavePedido}/${randomUUID()}.${item.tipoConteudo}`
        const caminhoFisico = this.caminhoFisicoDaChave(chaveArmazenamento)
        await mkdir(dirname(caminhoFisico), { recursive: true })
        // "wx": nunca sobrescreve (a chave tem uuid; colisão é inaceitável).
        await writeFile(caminhoFisico, item.buffer, { flag: "wx" })
        caminhosEscritos.push(caminhoFisico)
        linhasDocumentos.push({
          nomeOriginal: item.nomeOriginal,
          mimeType: item.mimeType,
          tamanhoBytes: item.buffer.length,
          caminhoArmazenamento: chaveArmazenamento,
          tipoConteudo: item.tipoConteudo,
        })
      }
    } catch (erro) {
      await this.removerArquivos(caminhosEscritos)
      if (erro instanceof BadRequestException) throw erro
      this.logger.error(`Falha ao gravar documentos do pedido em disco: ${String(erro)}`)
      throw new BadRequestException(
        "Falha ao armazenar os arquivos no servidor. Tente novamente.",
      )
    }

    // 7) texto livre → documento texto_livre com o texto gravado no banco
    //    (não é arquivo — fica na fonte única, nunca exposto na resposta).
    if (textoLivre !== null) {
      linhasDocumentos.push({
        nomeOriginal: null,
        mimeType: "text/plain",
        tamanhoBytes: Buffer.byteLength(textoLivre, "utf8"),
        caminhoArmazenamento: null,
        tipoConteudo: "texto_livre",
        textoExtraido: textoLivre,
      })
    }

    // 8) pedido + documentos na MESMA transação (atômico — padrão anexos).
    const agora = new Date()
    try {
      await (db.transaction as (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>)(
        async (tx) => {
          const txDb = tx as typeof db
          // Uso do cupom reservado AQUI (1269/S2): a linha do cupom é travada
          // (FOR UPDATE) e os usos derivados recontados antes de escrever o
          // pedido — corrida com esgotamento deixa o pedido SEM desconto
          // (outcome vira `esgotado`), jamais ultrapassa max_usos e jamais
          // bloqueia a compra.
          if (reservaCupom && this.cupons) {
            const reservado = await this.cupons.tentarReservarUsoEmTx(tx, {
              registro: reservaCupom.registro,
              snapshot: reservaCupom.snapshot,
              valorDescontadoPrevistoCentavos: reservaCupom.valorPrevistoCentavos,
            })
            if (!reservado) {
              reservaCupom = null
              outcomeCupom = {
                aplicado: false,
                motivo: "esgotado",
                mensagem: VITRINE_CUPOM_MENSAGEM_CORRIDA_ESGOTADO,
              }
            }
          }
          const [insercao] = await txDb.insert(pedidos).values({
            nomeNegocio: dados.nomeNegocio,
            nomeContato: dados.nomeContato,
            // Nome escolhido pelo cliente para a IA (contrato obrigatório desde
            // a tarefa "Nome da IA"); NULL só existe em linhas anteriores à coluna.
            nomeAgente: dados.nomeAgente,
            email: dados.email,
            telefone: dados.telefone,
            planoId: Number(plano.id),
            ciclo: dados.ciclo,
            informacoesNegocio: dados.informacoesNegocio ?? null,
            // Fonte única: status SEMPRE 'criado' — nunca do payload.
            status: "criado",
            consentimentoLgpd: true,
            tokenAcompanhamento,
            criadoEm: agora,
            emAtualizacao: agora,
            // `cupom_id` só entra na linha quando houve reserva de uso
            // (1269/S2) — sem cupom o INSERT permanece byte-idêntico ao legado.
            ...(reservaCupom ? { cupomId: reservaCupom.registro.id } : {}),
          })
          const pedidoId = Number(insercao.insertId)
          // INSERT de `cupons_usos` no MESMO tx (snapshot congelado + valor
          // previsto; UNIQUE pedido_id garante um uso por pedido).
          if (reservaCupom && this.cupons) {
            await this.cupons.registrarUsoNoPedido(tx, {
              cupomId: reservaCupom.registro.id,
              pedidoId,
              snapshot: reservaCupom.snapshot,
              valorDescontadoPrevistoCentavos: reservaCupom.valorPrevistoCentavos,
            })
          }
          if (linhasDocumentos.length > 0) {
            await txDb
              .insert(documentos)
              .values(linhasDocumentos.map((linha) => ({ pedidoId, ...linha })))
          }
        },
      )
    } catch (erro) {
      // Não deixar arquivo órfão se a persistência falhou (rollback da tx).
      await this.removerArquivos(caminhosEscritos)
      throw erro
    }

    // 9) E-mail de confirmação (tarefa 1158 — R1/R3): APENAS após o commit
    //    (pedido criado é 1 e-mail por criação), fire-and-forget — o
    //    serviço nunca lança e o contrato strict da resposta é inalterado.
    //    O resumo monetário vem do pricing single-source
    //    (plano_produto_slug → core.planos_produto), nunca da tabela do
    //    projeto; vínculo ausente/inativo → resumo sem valor (o pedido
    //    continua criável; a cobrança no checkout segue as regras próprias).
    const precoConfirmacao = await this.precoDoPlanoParaEmail(
      typeof plano.planoProdutoSlug === "string" && plano.planoProdutoSlug !== ""
        ? plano.planoProdutoSlug
        : null,
    )
    void this.emails?.enviarConfirmacao({
      nomeContato: dados.nomeContato,
      email: dados.email,
      planoNome: String(plano.nome),
      ciclo: dados.ciclo,
      precoMensal: precoConfirmacao?.precoMensal ?? 0,
      precoSetup: precoConfirmacao?.precoSetup ?? null,
      telefone: dados.telefone,
      informacoesNegocio: dados.informacoesNegocio ?? null,
      token: tokenAcompanhamento,
      baseWeb: this.env.vitrineWebBaseUrl,
    })
      .catch((erro) =>
        this.logger.error(
          `E-mail de confirmação do pedido falhou (sem efeito no fluxo): ${erro instanceof Error ? erro.name : "erro"}`,
        ),
      )

    // Barreira final: a resposta SÓ sai no contrato strict (token +
    // confirmação — nada de id interno).
    return vitrinePedidoCriacaoRespostaSchema.parse({
      tokenAcompanhamento,
      status: "criado",
      criadoEm: agora.toISOString(),
      mensagem:
        "Pedido recebido. Guarde o token de acompanhamento — ele é a única " +
        "forma de consultar o seu pedido.",
      // Outcome do cupom digitado (1269/S2) — ausente quando nenhum código foi
      // enviado: resposta idêntica à de sempre.
      ...(outcomeCupom ? { cupom: outcomeCupom } : {}),
    })
  }

  /** `dados` do multipart: aceita JSON string (padrão) ou objeto (defesa). */
  private parseDados(dadosBruto: unknown): ReturnType<typeof vitrinePedidoDadosSchema.parse> {
    if (dadosBruto === undefined || dadosBruto === null || dadosBruto === "") {
      throw new BadRequestException(
        "Campo 'dados' ausente — envie o JSON do pedido em multipart/form-data.",
      )
    }
    let payload: unknown = dadosBruto
    if (typeof dadosBruto === "string") {
      try {
        payload = JSON.parse(dadosBruto)
      } catch {
        throw new BadRequestException("Campo 'dados' não é um JSON válido.")
      }
    }
    try {
      return vitrinePedidoDadosSchema.parse(payload)
    } catch (erro) {
      if (erro instanceof ZodError) {
        throw new BadRequestException(`Dados do pedido inválidos — ${descreverErrosZod(erro)}.`)
      }
      throw erro
    }
  }

  /** `textoLivre` do multipart: ausente/vazio → null; não vazio → texto. */
  private parseTextoLivre(textoLivreBruto: unknown): string | null {
    if (textoLivreBruto === undefined || textoLivreBruto === null) return null
    if (typeof textoLivreBruto !== "string") {
      throw new BadRequestException("Campo 'textoLivre' deve ser texto.")
    }
    const texto = textoLivreBruto.trim()
    if (texto === "") return null
    try {
      vitrinePedidoTextoLivreSchema.parse(texto)
    } catch (erro) {
      if (erro instanceof ZodError) {
        throw new BadRequestException(`Texto livre inválido — ${descreverErrosZod(erro)}.`)
      }
      throw erro
    }
    return texto
  }

  // ==========================================================================
  // Acompanhamento (GET /api/vitrine/pedidos/:token)
  // ==========================================================================

  /**
   * Somente o pedido do token: dados do negócio, nome do plano, ciclo,
   * status e metadados dos documentos (allow-list + parse strict). Token
   * fora do formato ou inexistente → 404 idêntico (não revela existência).
   */
  async acompanhar(token: string): Promise<VitrinePedidoAcompanhamento> {
    if (!VITRINE_TOKEN_ACOMPANHAMENTO_REGEX.test(token ?? "")) {
      throw new NotFoundException("Pedido não encontrado.")
    }
    const db = await this.vitrine.obterDbProjeto()
    const linha = (
      await db
        .select({
          id: pedidos.id,
          nomeNegocio: pedidos.nomeNegocio,
          nomeContato: pedidos.nomeContato,
          email: pedidos.email,
          telefone: pedidos.telefone,
          informacoesNegocio: pedidos.informacoesNegocio,
          planoNome: planosTable.nome,
          planoProdutoSlug: planosTable.planoProdutoSlug,
          ciclo: pedidos.ciclo,
          status: pedidos.status,
          statusAssinatura: pedidos.statusAssinatura,
          proximaCobranca: pedidos.proximaCobranca,
          inadimplenteDesde: pedidos.inadimplenteDesde,
          criadoEm: pedidos.criadoEm,
          // Cupom (tarefa 1269/S6 — ADITIVO): vínculo do uso e plano de
          // preços persistido pelo checkout. NULL em pedidos legados/sem
          // cupom — o bloco de resposta nem nasce (corpo byte-idêntico).
          cupomId: pedidos.cupomId,
          planoPrecosMeses: pedidos.planoPrecosMeses,
        })
        .from(pedidos)
        .innerJoin(planosTable, eq(planosTable.id, pedidos.planoId))
        .where(eq(pedidos.tokenAcompanhamento, token))
        .limit(1)
    ).at(0)
    if (!linha) {
      throw new NotFoundException("Pedido não encontrado.")
    }

    const docs = await db
      .select({
        nomeOriginal: documentos.nomeOriginal,
        tipoConteudo: documentos.tipoConteudo,
        tamanhoBytes: documentos.tamanhoBytes,
      })
      .from(documentos)
      .where(eq(documentos.pedidoId, Number(linha.id)))
      .orderBy(asc(documentos.id))

    // Barreira final: nada interno (id, caminhoArmazenamento, textoExtraido,
    // pagamentoId, linkAgente, scriptEmbed) sobrevive ao contrato strict.
    // Bloco "minha assinatura" (tarefa 1268/S6 — R5/R8, ADITIVO): pedido
    // legado/avulso (status_assinatura NULL) responde sem nenhum campo novo
    // — exatamente como antes. O valor do ciclo vem de core.planos_produto
    // (pricing-ssot, mesma fonte do checkout), nunca da tabela do projeto.
    const assinatura: Record<string, unknown> = {}
    if (linha.statusAssinatura) {
      assinatura.statusAssinatura = linha.statusAssinatura
      const proxima = this.parseDataAssinatura(linha.proximaCobranca)
      if (proxima) assinatura.proximaCobranca = proxima.toISOString()
      const valorCiclo = await this.valorRecorrenteDoPlano(
        typeof linha.planoProdutoSlug === "string" ? linha.planoProdutoSlug : "",
        linha.ciclo as "mensal" | "anual",
      )
      if (valorCiclo !== null) assinatura.valorCicloCentavos = valorCiclo
      if (linha.statusAssinatura === "inadimplente") {
        assinatura.avisoInadimplencia = this.avisoInadimplencia(linha.inadimplenteDesde)
      }
      // Histórico de cobranças (tarefa 1268/S9 — R8): linhas de
      // `pagamentos_pedido` reduzidas ao contrato do cliente (ciclo,
      // competência, valor, data, status). `payment_id_mp`, origem, motivo,
      // operador e comprovante NÃO saem daqui — auditoria é da tela admin
      // (S8). Ausente enquanto não há lançamento (pedido pago ainda sem ciclo
      // registrado ou contrato antigo), exatamente como antes da coluna.
      const lancamentos = await db
        .select({
          instalamento: pagamentosPedido.instalamento,
          referenciaMes: pagamentosPedido.referenciaMes,
          valorCentavos: pagamentosPedido.valorCentavos,
          dataPagamento: pagamentosPedido.dataPagamento,
          status: pagamentosPedido.status,
        })
        .from(pagamentosPedido)
        .where(eq(pagamentosPedido.pedidoId, Number(linha.id)))
      if (lancamentos.length > 0) {
        assinatura.historicoCobrancas = lancamentos
          .map((lancamento) => ({
            instalamento: Number(lancamento.instalamento),
            referenciaMes: this.referenciaMesParaAnoMes(lancamento.referenciaMes),
            valorCentavos: Number(lancamento.valorCentavos),
            dataPagamento:
              (this.parseDataAssinatura(lancamento.dataPagamento) ??
                new Date(0)).toISOString(),
            status: lancamento.status as "aprovado" | "recusado" | "pendente",
          }))
          .sort((a, b) => a.instalamento - b.instalamento)
      }
    }
    return vitrinePedidoAcompanhamentoSchema.parse({
      nomeNegocio: linha.nomeNegocio,
      nomeContato: linha.nomeContato,
      email: linha.email,
      telefone: linha.telefone,
      informacoesNegocio: linha.informacoesNegocio ?? null,
      planoNome: linha.planoNome,
      ciclo: linha.ciclo,
      status: linha.status,
      criadoEm: (linha.criadoEm as Date).toISOString(),
      documentos: docs.map((doc) => ({
        nomeOriginal: doc.nomeOriginal ?? null,
        tipoConteudo: doc.tipoConteudo,
        tamanhoBytes: doc.tamanhoBytes == null ? null : Number(doc.tamanhoBytes),
      })),
      ...assinatura,
      // Cupom (tarefa 1269/S6 — ADITIVO): presente SOMENTE quando o pedido
      // tem uso registrado (`cupons_usos.pedido_id` UNIQUE). O código vem
      // do snapshot CONGELADO no uso (edição posterior do cupom jamais
      // reescreve o histórico); `aplicado` é sempre true aqui — o outcome
      // de recusa na criação (motivo ≠ valido) NÃO reserva uso, então não
      // há linha e o pedido responde sem o campo (byte-idêntico ao legado).
      // `planoPrecos` é o plano mês a mês gravado pelo checkout — ausente
      // enquanto ele não gravou (cupom aplicado na criação, checkout ainda
      // não executado). Snapshot ilegível (anomalia) omite o bloco inteiro:
      // acompanhamento nunca quebra por dado de cupom corrompido.
      ...(await this.blocoCupomAcompanhamento(Number(linha.id))),
    })
  }

  /**
   * Bloco `cupom` do acompanhamento (tarefa 1269/S6): NULL quando o pedido
   * não tem uso, o snapshot é ilegível ou o código não normaliza — o spread
   * na resposta omite a chave e o corpo permanece idêntico ao legado.
   */
  private async blocoCupomAcompanhamento(
    pedidoId: number,
  ): Promise<Record<string, unknown>> {
    try {
      const db = await this.vitrine.obterDbProjeto()
      const [uso] = (await db
        .select({
          snapshotRegras: cuponsUsos.snapshotRegras,
          codigo: cuponsTabela.codigo,
        })
        .from(cuponsUsos)
        .innerJoin(cuponsTabela, eq(cuponsTabela.id, cuponsUsos.cupomId))
        .where(eq(cuponsUsos.pedidoId, pedidoId))
        .limit(1)) as Array<{
        snapshotRegras: unknown
        codigo: unknown
      }>
      if (!uso) return {}
      const snapshot = vitrineCupomSnapshotRegrasSchema.safeParse(uso.snapshotRegras)
      if (!snapshot.success) return {}
      const codigo = vitrineCupomCodigoSchema.safeParse(uso.codigo)
      if (!codigo.success) return {}
      // Plano de preços persistido pelo checkout (C4) — opcional: ausente
      // até o checkout gravar (cupom aplicado na criação, cobrança pendente).
      const linha = (await db
        .select({ planoPrecosMeses: pedidos.planoPrecosMeses })
        .from(pedidos)
        .where(eq(pedidos.id, pedidoId))
        .limit(1)) as Array<{ planoPrecosMeses: unknown }>
      const planoBruto = linha.at(0)?.planoPrecosMeses
      const plano =
        planoBruto == null
          ? undefined
          : vitrineCupomPlanoPrecosSchema.safeParse(planoBruto)
      const bloco: Record<string, unknown> = {
        codigo: codigo.data,
        aplicado: true,
        motivo: "valido" as const,
        mensagem: VITRINE_CUPOM_MENSAGEM_VALIDO,
      }
      if (plano?.success) bloco.planoPrecos = plano.data
      return { cupom: bloco }
    } catch {
      // Falha de leitura NUNCA derruba o acompanhamento (estado honesto do
      // pedido sem o bloco de cupom — mesma régua dos campos assinaturas).
      return {}
    }
  }

  /** Data de coluna timestamp (Date real ou string ISO em fixtures). */
  private parseDataAssinatura(valor: unknown): Date | null {
    if (valor == null) return null
    const data = valor instanceof Date ? valor : new Date(String(valor))
    return Number.isNaN(data.getTime()) ? null : data
  }

  /**
   * Competência da coluna `date` (Date real, string YYYY-MM-DD em fixtures ou
   * null) no formato exibível YYYY-MM do contrato. A coluna é NOT NULL no
   * schema; o "1970-01" é último recurso determinístico para valor ilegível
   * em fixture — dado corrompido nunca vira data inventada plausível.
   */
  private referenciaMesParaAnoMes(valor: unknown): string {
    if (typeof valor === "string" && /^\d{4}-\d{2}/.test(valor)) {
      return valor.slice(0, 7)
    }
    const data = this.parseDataAssinatura(valor)
    if (!data) return "1970-01"
    return `${String(data.getUTCFullYear()).padStart(4, "0")}-${String(
      data.getUTCMonth() + 1,
    ).padStart(2, "0")}`
  }

  /**
   * Aviso exibido enquanto a assinatura está inadimplente (R5): suspensão do
   * atendimento SEM exclusão, regularização reativa automaticamente. Texto
   * claro para o cliente, limitado pelo contrato shared (600).
   */
  private avisoInadimplencia(desde: unknown): string {
    const data = this.parseDataAssinatura(desde)
    const desdeTexto = data
      ? ` desde ${new Intl.DateTimeFormat("pt-BR", { dateStyle: "short" }).format(data)}`
      : ""
    return (
      `Sua assinatura está inadimplente${desdeTexto}. O atendimento do seu agente está ` +
      "suspenso (nenhum dado foi excluído) até a regularização do pagamento. " +
      "Assim que o pagamento for aprovado, a reativação é automática."
    )
  }

  // ==========================================================================
  // Armazenamento (chave lógica — o caminho físico nunca sai daqui)
  // ==========================================================================

  /**
   * Resolve o caminho físico da chave lógica DENTRO do VITRINE_DOCUMENTOS_DIR
   * (com guarda contra escape) — padrão do módulo de anexos.
   */
  private caminhoFisicoDaChave(chaveArmazenamento: string): string {
    const diretorio = resolve(this.env.vitrineDocumentosDir)
    const caminho = resolve(diretorio, ...chaveArmazenamento.split("/"))
    if (caminho !== diretorio && !caminho.startsWith(diretorio + sep)) {
      throw new BadRequestException("Chave de armazenamento inválida.")
    }
    return caminho
  }

  /** Remove arquivos já gravados quando a persistência falha (sem órfãos). */
  private async removerArquivos(caminhos: readonly string[]): Promise<void> {
    await Promise.all(caminhos.map((caminho) => unlink(caminho).catch(() => undefined)))
  }

  // ==========================================================================
  // Checkout MP (POST /api/vitrine/pedidos/:token/checkout) — macro #10 4/11
  // ==========================================================================

  /**
   * Gera checkout Mercado Pago do pedido: valida o token, carrega
   * pedido+plano server-side, calcula o valor pela regra CONFIRMADA (#1698),
   * cria customer + ASSINATURA RECORRENTE REAL (preapproval, tarefa 1268/S3)
   * no gateway com external_reference 'vitrine-pedido:<pedidoId>' e move
   * criado→aguardando_pagamento em UPDATE condicional por status. O
   * preapprovalId vai para pedidos.assinatura_id e (por compatibilidade com
   * consumidores atuais) também para pagamento_id. Pedido já em
   * aguardando_pagamento mantém o status e só atualiza os ids da assinatura.
   * A resposta passa SEMPRE pelo parse strict de vitrineCheckoutRespostaSchema
   * — nenhum campo interno vaza e o corpo da requisição não é entrada (status
   * nunca vem do cliente). Com cupom (tarefa 1269/S2) a parcela pode zerar: o
   * PSP é pulado e a resposta real sai por `vitrineCheckoutCupomPagoRespostaSchema`
   * (sem link de pagamento; contrato discriminável
   * `VitrineCheckoutRespostaPossivel` — o tipo declarado permanece o legado
   * para não alterar specs/consumidores existentes, e o cast de saída é a
   * única ponte; consumidores da parcela zero discriminarão pelo `status`).
   */
  async criarCheckout(token: string): Promise<VitrineCheckoutResposta> {
    // Formato inválido → 404 sem tocar no banco (idêntico ao acompanhar).
    if (!VITRINE_TOKEN_ACOMPANHAMENTO_REGEX.test(token ?? "")) {
      throw new NotFoundException("Pedido não encontrado.")
    }

    const db = await this.vitrine.obterDbProjeto()

    // Pedido + plano (join server-side): o vínculo `plano_produto_slug`
    // resolve o preço em core.planos_produto (fonte única — pricing-ssot);
    // a tabela do projeto não guarda mais colunas de preço.
    const linha = (
      await db
        .select({
          id: pedidos.id,
          status: pedidos.status,
          nomeContato: pedidos.nomeContato,
          email: pedidos.email,
          ciclo: pedidos.ciclo,
          planoId: pedidos.planoId,
          planoProdutoSlug: planosTable.planoProdutoSlug,
          // Cupom (1269/S2): presença do uso na criação + vínculo lazy do
          // comprador + origem de pagamento p/ replay idempotente.
          cupomId: pedidos.cupomId,
          usuarioId: pedidos.usuarioId,
          origemPagamento: pedidos.origemPagamento,
        })
        .from(pedidos)
        .innerJoin(planosTable, eq(planosTable.id, pedidos.planoId))
        .where(eq(pedidos.tokenAcompanhamento, token))
        .limit(1)
    ).at(0)

    if (!linha) {
      throw new NotFoundException("Pedido não encontrado.")
    }

    // Somente criado/aguardando_pagamento geram checkout; pago, provisionando,
    // entregue e falha respondem 409 claro (checkout não disponível).
    const statusAtual = linha.status
    // Replay (1269/S2): pedido zerado pago por cupom não reabre checkout — a
    // chamada repetida devolve o MESMO contrato de venda paga (sem PSP, sem
    // efeitos novos; a transição original já disparou o provisionamento).
    if (statusAtual === "pago" && linha.origemPagamento === "cupom") {
      // Corpo real: `VitrineCheckoutCupomPagoResposta` (cast de compatibilidade
      // com o contrato declarado legado — ver doc do método).
      return this.respostaCheckoutCupomPago() as unknown as VitrineCheckoutResposta
    }
    if (statusAtual !== "criado" && statusAtual !== "aguardando_pagamento") {
      throw new ConflictException(
        "Checkout indisponível: este pedido não está aguardando pagamento.",
      )
    }

    const pedidoId = Number(linha.id)
    const ciclo: BillingCycle = linha.ciclo === "anual" ? "yearly" : "monthly"
    // Single source of truth do preço (pricing-ssot): o checkout NUNCA lê a
    // tabela do projeto (colunas de preço removidas na migração 0003) — o
    // valor é derivado do vínculo `plano_produto_slug` → core.planos_produto
    // (mesmo lookup do card público). Sem vínculo válido (slug ausente,
    // interno inexistente ou inativo) o pedido não é cobrável; slug de
    // teste (R5) nem chega ao lookup: 400 direto.
    const slugProduto = typeof linha.planoProdutoSlug === "string" && linha.planoProdutoSlug !== ""
      ? linha.planoProdutoSlug
      : null
    if (ehSlugDeTeste(slugProduto)) {
      this.logger.error(
        `Pedido ${pedidoId}: plano de teste em core.planos_produto (slug=${String(slugProduto)}) — cobrança recusada.`,
      )
      throw new BadRequestException("Plano sem preço interno: plano de teste não é cobrável.")
    }
    const preco = slugProduto
      ? (await this.vitrine.obterPrecosPlanosProduto([slugProduto])).get(slugProduto) ?? null
      : null
    // Regra CONFIRMADA (#1698) agora em centavos diretos da tabela interna:
    // (setup ?? 0) + mensal × (anual ? 12 : 1) — sem desconto de anualidade.
    const mensalCentavos =
      preco !== null && preco.ativo && Number.isFinite(preco.precoCentavos)
        ? preco.precoCentavos
        : Number.NaN
    const valorCentavos = Number.isFinite(mensalCentavos)
      ? Math.round((preco?.setupCentavos ?? 0) + mensalCentavos * (ciclo === "yearly" ? 12 : 1))
      : Number.NaN
    if (!Number.isFinite(valorCentavos) || valorCentavos <= 0) {
      // Sem vínculo válido (slug ausente, interno inexistente, inativo ou
      // preço inválido) → 400 claro, NUNCA um valor derivado da tabela do
      // projeto (que não guarda mais preço).
      this.logger.error(
        `Pedido ${pedidoId}: plano sem preço válido em core.planos_produto (slug=${String(slugProduto)}).`,
      )
      throw new BadRequestException("Plano sem preço interno.")
    }

    // Cupom (1269/S2 — C4): havendo uso registrado na criação, o checkout
    // honra o SNAPSHOT congelado (expiração/inativação/usos posteriores não
    // alteram este pedido) e recalcula a parcela sobre a base core. Uso
    // ilegível (anomalia) → preço cheio legado; a compra nunca trava.
    let resultadoCupom: ResultadoPlanoCupom | null = null
    if (linha.cupomId != null && this.cupons) {
      const uso = await this.cupons.obterUsoParaCheckout(db, pedidoId)
      if (uso) {
        // Revalidação anti-abuso do vínculo LAZY: o pedido pode ter sido
        // associado a um usuário entre a criação e este checkout (canal
        // usuario_id SEMPRE; canal e-mail recai sobre o dono atual).
        const recusa = await this.cupons.revalidarAntiAbuso({
          donoUsuarioId: uso.donoUsuarioId,
          pedidoUsuarioId: linha.usuarioId == null ? null : Number(linha.usuarioId),
          pedidoEmail: String(linha.email),
        })
        if (recusa) {
          throw new ForbiddenException(recusa.mensagem)
        }
        resultadoCupom = this.cupons.calcularPlano({
          base: { setupCentavos: preco?.setupCentavos ?? 0, mensalCentavos },
          ciclo: linha.ciclo === "anual" ? "anual" : "mensal",
          snapshot: uso.snapshot,
        })
        // (5) `plano_precos_meses` persistido ANTES de cobrar (ou de marcar
        // pago) — contrato consumido pela tarefa de pagamento recorrente.
        await db
          .update(pedidos)
          .set({ planoPrecosMeses: resultadoCupom.plano })
          .where(eq(pedidos.id, pedidoId))
        if (resultadoCupom.parcelaCentavos <= 0) {
          // (6) Parcela zero ⇒ PULAR o Mercado Pago por completo (decisão do
          // Alexandre): nenhuma chamada a customer/preapproval; pago por UPDATE
          // condicional idempotente com origem 'cupom' e os mesmos efeitos da
          // primeira transição paga — o worker provisiona o pedido pago.
          return (await this.finalizarCheckoutPorCupom(token, pedidoId)) as unknown as VitrineCheckoutResposta
        }
      } else {
        this.logger.error(
          `Pedido ${pedidoId}: uso de cupom ${String(linha.cupomId)} sem snapshot legível — checkout segue sem desconto.`,
        )
      }
    }
    // Total efetivo cobrado AGORA: com cupom é a parcela descontada; sem cupom
    // exatamente o valor legado (byte-identidade do fluxo MP).
    const valorParcelaCobradaCentavos =
      resultadoCupom !== null ? resultadoCupom.parcelaCentavos : valorCentavos

    const externalReference = `${VITRINE_EXTERNAL_REFERENCE_PREFIXO}${pedidoId}`
    // Guarda anti-regressão do checkout MP (bug D2 do E2E 2026-12-07): com
    // `auto_return: "approved"` o Mercado Pago exige HTTPS nas back_urls —
    // base http://, localhost ou IP nu faz o gateway responder 400 opaco
    // (invalid_auto_return). Falha ANTES de criar customer/preferência,
    // citando a variável responsável. Só para PSP=mercadopago — outro PSP
    // não usa as back_urls hospedadas do MP.
    if (this.env.pspProvider === "mercadopago") {
      validarBaseUrlCheckoutVitrine(this.env.vitrineWebBaseUrl)
    }
    const backUrl = `${this.env.vitrineWebBaseUrl.replace(/\/+$/, "")}/vitrine-ia/pedido/${token}`
    // notification_url do webhook de pagamento (tarefa 1242): lida ANTES do
    // gateway — valor inválido falha nomeando VITRINE_PSP_NOTIFICATION_URL
    // sem nenhuma chamada ao MP (mesma posição da guarda de back_urls).
    // Vazio = payload idêntico ao de antes (comportamento antigo).
    const notificationUrl = this.env.vitrinePspNotificationUrl

    // Recorrência da assinatura REAL (tarefa 1268/S3): a mensalidade do ciclo
    // — anual = 12 × mensal com frequência de 12 meses (regra de soma vigente
    // mantida). O setup só integra a PRIMEIRA cobrança (valorCentavos).
    // DECISÃO registrada: core.planos_produto NÃO tem coluna de desconto hoje
    // (PrecoPlanoProduto expõe só precoCentavos/setupCentavos); se/quando
    // existir, o desconto entra aqui (first e recurring descontados) — o
    // gateway permanece neutro e o preço nunca vem da tabela do projeto.
    const recorrenteCentavos = Math.round(mensalCentavos * (ciclo === "yearly" ? 12 : 1))
    // Cupom (1269/S2): a recorrência base do preapproval NÃO é reprogramada
    // aqui — o plano efetivo mês a mês fica persistido em
    // `pedidos.plano_precos_meses` e é contrato da tarefa de pagamento
    // recorrente consumir (desconto vigente na compra atual + plano registrado).

    // Customer + assinatura recorrente (preapproval) no gateway — a
    // preferência de pagamento único (createSubscription) saiu do checkout da
    // vitrine (1268/S3); o fluxo legado do painel billing não é tocado.
    // Credenciais só no backend — o adaptador MercadoPago carrega o token;
    // nada disso atravessa aqui.
    let preapprovalId: string
    let checkoutUrl: string
    try {
      await this.gateway.createCustomer({
        externalReference,
        name: linha.nomeContato,
        email: linha.email,
      })
      if (typeof this.gateway.createPreapproval !== "function") {
        // Implementação legada do contrato sem recorrência: cai no MESMO 400
        // genérico de falha de gateway — nunca recai silenciosamente na
        // preference de pagamento único disfarçada de assinatura.
        throw new Error("Gateway de pagamento sem suporte a assinatura recorrente")
      }
      const assinatura = await this.gateway.createPreapproval({
        externalReference,
        payerEmail: linha.email,
        planName: `Vitrine IA — Pedido ${pedidoId}`,
        recurringAmountInCents: recorrenteCentavos,
        cycle: ciclo,
        firstChargeAmountInCents: valorParcelaCobradaCentavos,
        currency: "BRL",
        checkoutSuccessUrl: backUrl,
        checkoutFailureUrl: backUrl,
        checkoutPendingUrl: backUrl,
        ...(notificationUrl ? { notificationUrl } : {}),
      })
      preapprovalId = assinatura.preapprovalId
      checkoutUrl = assinatura.checkoutUrl
    } catch (erro) {
      // Sem corpo de resposta do gateway no log (pode conter credencial) —
      // apenas a classe da falha e o id do pedido.
      this.logger.error(
        `Checkout do pedido ${pedidoId} falhou no gateway: ${erro instanceof Error ? erro.name : "erro"}`,
      )
      throw new BadRequestException("Falha ao preparar o pagamento. Tente novamente.")
    }

    // Transição condicional por status: corrida não avança/regride; se já
    //    estava aguardando_pagamento, só os ids da assinatura são atualizados.
    //    E-mail de 'aguardando pagamento' (tarefa 1158) SOMENTE quando o
    //    UPDATE de fato moveu criado→aguardando_pagamento (affectedRows=1);
    //    checkout repetido em pedido já aguardando NÃO reenvia (R2).
    let movidoParaAguardando = false
    if (statusAtual === "criado") {
      const [resultadoAguardando] = await db
        .update(pedidos)
        .set({
          status: "aguardando_pagamento",
          pagamentoId: preapprovalId,
          assinaturaId: preapprovalId,
        })
        .where(and(eq(pedidos.tokenAcompanhamento, token), eq(pedidos.status, "criado")))
      movidoParaAguardando =
        Number((resultadoAguardando as { affectedRows?: number } | undefined)?.affectedRows ?? 0) > 0
    } else {
      await db
        .update(pedidos)
        .set({ pagamentoId: preapprovalId, assinaturaId: preapprovalId })
        .where(
          and(
            eq(pedidos.tokenAcompanhamento, token),
            eq(pedidos.status, "aguardando_pagamento"),
          ),
        )
    }

    if (movidoParaAguardando) {
      void this.emails
        ?.enviarMudancaStatus({
          nomeContato: linha.nomeContato,
          email: linha.email,
          planoNome: await this.planoNomeParaEmail(pedidoId),
          novoStatus: "aguardando_pagamento",
          token,
          baseWeb: this.env.vitrineWebBaseUrl,
        })
        .catch((erro) =>
          this.logger.error(
            `E-mail de aguardando pagamento do pedido ${pedidoId} falhou (sem efeito no fluxo): ${erro instanceof Error ? erro.name : "erro"}`,
          ),
        )
    }

    // Barreira final: a resposta só sai no contrato strict (checkoutUrl +
    // status). ids internos do gateway não são expostos publicamente.
    return vitrineCheckoutRespostaSchema.parse({
      checkoutUrl,
      status: "aguardando_pagamento",
    })
  }

  // ==========================================================================
  // Cancelamento da assinatura (tarefa 1268/S7 — R6)
  // ==========================================================================

  /**
   * Cancelamento pela página de acompanhamento (token é a credencial — mesma
   * regra das rotas de token da vitrine: formato inválido ou inexistente →
   * 404 idêntico, sem enumerar existência e sem tocar no gateway).
   */
  async cancelarAssinaturaPorToken(token: string): Promise<VitrineAssinaturaCancelarResposta> {
    if (!VITRINE_TOKEN_ACOMPANHAMENTO_REGEX.test(token ?? "")) {
      throw new NotFoundException("Pedido não encontrado.")
    }
    const db = await this.vitrine.obterDbProjeto()
    const linha = (
      await db
        .select({ id: pedidos.id })
        .from(pedidos)
        .where(eq(pedidos.tokenAcompanhamento, token))
        .limit(1)
    ).at(0)
    if (!linha) {
      throw new NotFoundException("Pedido não encontrado.")
    }
    return this.cancelarAssinaturaDoPedido(Number(linha.id), "cliente")
  }

  /**
   * Cancelamento pelo painel admin (R6). `pedidoId` vem da rota dedicada —
   * inteiro positivo ou 400 claro; pedido inexistente responde 404 como na
   * rota pública (mesma core do cancelamento adiante).
   */
  async cancelarAssinaturaPorPedidoId(
    pedidoId: string | number,
  ): Promise<VitrineAssinaturaCancelarResposta> {
    const n = Number(pedidoId)
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new BadRequestException("id de pedido inválido")
    }
    return this.cancelarAssinaturaDoPedido(n, "admin")
  }

  /**
   * Fluxo único do cancelamento (S7 — R6): valida o estado local, cancela o
   * preapproval no gateway PRIMEIRO e só então persiste
   * `status_assinatura='cancelada'` + `assinatura_cancelada_em`. Falha ou
   * timeout do PSP → 400 claro SEM gravar 'cancelada' (nunca estado local
   * divergente; o admin pode relançar). Sem estorno e sem apagamento de
   * lançamentos — renovações cessam; pagamentos já confirmados valem até o
   * fim do ciclo (mensagem registra a regra; lançamento manual segue
   * possível). Provisionamento intacto: `pedidos.status` não é tocado e o
   * atendente do pedido cancelado NÃO é suspenso nem excluído. Renovação que
   * chegar depois (MP pode emitir a última) é lançada no razão sem reativar
   * — trava já existente em `registrarRenovacaoAssinatura` ('cancelada' nunca
   * vira 'ativa').
   *
   * Transições recusadas ANTES de qualquer chamada ao PSP: pedido sem
   * `assinatura_id` → 409 claro; já 'cancelada' → 409 (idempotência por
   * recusa — re-cancelar não re-chama o gateway); 'expirada' → 409 (ciclo
   * encerrado pelo reconciliador — renovações já cessaram). Estado NULL com
   * assinatura real (checkout criado, primeiro ciclo ainda não aprovado) é
   * cancelável: encerra o preapproval antes de qualquer cobrança.
   */
  private async cancelarAssinaturaDoPedido(
    pedidoId: number,
    canal: "cliente" | "admin",
  ): Promise<VitrineAssinaturaCancelarResposta> {
    const db = await this.vitrine.obterDbProjeto()
    const linha = (
      await db
        .select({
          assinaturaId: pedidos.assinaturaId,
          statusAssinatura: pedidos.statusAssinatura,
        })
        .from(pedidos)
        .where(eq(pedidos.id, pedidoId))
        .limit(1)
    ).at(0)
    if (!linha) {
      throw new NotFoundException("Pedido não encontrado.")
    }
    const assinaturaId =
      typeof linha.assinaturaId === "string" && linha.assinaturaId !== ""
        ? linha.assinaturaId
        : null
    if (!assinaturaId) {
      throw new ConflictException(
        "Este pedido não possui assinatura de pagamento recorrente — nada para cancelar.",
      )
    }
    if (linha.statusAssinatura === "cancelada") {
      throw new ConflictException("A assinatura deste pedido já está cancelada.")
    }
    if (linha.statusAssinatura === "expirada") {
      throw new ConflictException(
        "A assinatura deste pedido já está encerrada — nada para cancelar.",
      )
    }
    if (!this.gateway.cancelSubscription) {
      throw new BadRequestException(
        "Gateway de pagamento sem suporte a cancelamento de assinatura.",
      )
    }

    // 1) PSP primeiro: sem confirmação do gateway nada é gravado.
    try {
      await this.gateway.cancelSubscription(assinaturaId)
    } catch (erro) {
      this.logger.error(
        `Pedido ${pedidoId}: cancelamento da assinatura ${assinaturaId} falhou no gateway (${canal}): ${erro instanceof Error ? erro.message : "erro"}`,
      )
      throw new BadRequestException(
        "Não foi possível cancelar a assinatura no gateway de pagamento. " +
          "Nenhum cancelamento foi registrado — tente novamente.",
      )
    }

    // 2) Persistência só depois do PSP. `pedidos.status` fica intacto (R9);
    // nenhum efeito no provisionamento ou na inadimplência daqui.
    const agora = new Date()
    await db
      .update(pedidos)
      .set({ statusAssinatura: "cancelada", assinaturaCanceladaEm: agora })
      .where(eq(pedidos.id, pedidoId))
    this.logger.log(
      `Pedido ${pedidoId}: assinatura ${assinaturaId} cancelada no gateway (${canal}) — status_assinatura 'cancelada'.`,
    )

    return vitrineAssinaturaCancelarRespostaSchema.parse({
      statusAssinatura: "cancelada",
      assinaturaCanceladaEm: agora.toISOString(),
      mensagem:
        "Assinatura cancelada. As próximas cobranças estão encerradas. " +
        "Pagamentos já confirmados não são estornados e continuam válidos até o fim do ciclo pago. " +
        "Para qualquer ajuste posterior, fale com o atendimento — lançamentos manuais seguem possíveis.",
    })
  }

  // ==========================================================================
  // Webhook público MP (POST /api/vitrine/pagamentos/webhook) — macro #10 4/11
  // ==========================================================================

  /**
   * Webhook público de pagamentos da vitrine (rota distinta de
   * /api/billing/webhook — o fluxo do motor não é tocado). A autenticação é a
   * assinatura HMAC do gateway, mesmo padrão do BillingWebhookController (sem
   * JWT). Pagamento aprovado é SEMPRE reconfirmado server-side via
   * getPayment antes de qualquer escrita — a allowlist inclui
   * payment.created (prova do painel MP, tarefa payment-created: pagamentos
   * aprovados por meio instantâneo, ex. saldo em conta, chegam SOMENTE como
   * created, sem payment.updated posterior; engoli-lo prende o pedido pago em
   * 'aguardando_pagamento' para sempre), mas o status alegado no evento nunca
   * é fonte de verdade; o pedido avança por UPDATE
   * condicional ('criado'|'aguardando_pagamento' → 'pago'), o que torna
   * redelivery idempotente (affectedRows=0 → 200 sem nova transição) e impede
   * regressão de 'pago'. Pagamento recusado/pendente mantém o status explícito
   * do pedido (decisão #1698 — 'falha' não é usado por pagamento). Eventos
   * desconhecidos ou external_reference fora do prefixo 'vitrine-pedido:' →
   * 200 sem efeito colateral. Falhas de gateway/BD não são engolidas: o 500
   * provoca redelivery do PSP, que é segura pela idempotência. Exceção:
   * HTTP 401/403 no getPayment (credencial recusada pelo PSP) vira alerta
   * explícito à Global + 200 sem transição — nenhum retry do MP confirma o
   * payment com credencial inválida, e o loop inútil termina pelo alerta.
   */
  async receberWebhook(
    payload: unknown,
    rawBody: string,
    signature?: string,
    requestId?: string,
  ): Promise<{ received: true; duplicate?: boolean }> {
    // 1) Autenticação: assinatura HMAC sobre o corpo bruto (400 se ausente/
    //    inválida). dataId vem do corpo parseado — nada de consulta ao banco.
    const dataId = this.webhookDataId(payload)
    if (
      !dataId ||
      !this.gateway.validateWebhookSignature({ rawBody, dataId, requestId, signature })
    ) {
      throw new BadRequestException("Assinatura de webhook inválida")
    }
    if (!this.isRecord(payload)) {
      throw new BadRequestException("Payload de webhook inválido")
    }

    // 2) Somente eventos de payment (approved/updated/created) seguem para a
    //    reconfirmação do passo 3 — created entra na allowlist porque o MP
    //    entrega pagamentos aprovados por meio instantâneo (saldo em conta)
    //    APENAS como payment.created e considera a notação consumida no 200
    //    (painel Developers, app 1215931185322475: 3 entregas `created`, zero
    //    `updated`). A transição continua condicionada ao getPayment approved;
    //    qualquer outro evento (subscription.*, payment.refused, fraude,
    //    type/ação ausentes) é 200 sem efeito e SEM getPayment.
    const tipo = this.webhookType(payload)
    // Estorno/chargeback (tarefa 1269/S3 — C5): eventos que eram ignorados
    // cancelam os créditos do pedido. Mesma doutrina da transição paga: o
    // status alegado no evento não é fonte de verdade — só getPayment
    // reconfirma — e a resposta é sempre 200 (redelivery não duplica efeito).
    if (tipo === "payment.refunded" || tipo === "payment.charged_back") {
      return this.tratarEventoEstorno(dataId, payload, tipo)
    }
    if (
      tipo !== "payment.approved" &&
      tipo !== "payment.updated" &&
      tipo !== "payment.created"
    ) {
      return { received: true }
    }

    // 3) Reconfirmação server-side: o status alegado no evento não é fonte de
    //    verdade — apenas getPayment confirma. Recusado/pendente → mantém.
    //    401/403 (credencial recusada): transicionar é proibido pela regra e o
    //    retry do MP jamais vai confirmar — alerta-se a Global com payment_id +
    //    external_reference e responde-se 200 para encerrar o loop inútil
    //    (recuperação via nova entrega de evento ou ação humana informada pelo
    //    alerta). Demais erros de gateway (rede/5xx/timeout) seguem propagando
    //    500 para provocar redelivery, como antes.
    let payment: BillingPayment
    try {
      payment = await this.gateway.getPayment(dataId)
    } catch (erro) {
      if (erro instanceof MercadoPagoApiError && (erro.status === 401 || erro.status === 403)) {
        await this.alertarWebhookSemReconfirmacao(dataId, payload, erro.status)
        return { received: true }
      }
      throw erro
    }
    if (payment.status !== "approved") {
      return { received: true }
    }

    // 4) Pedido resolvido pelo external_reference confirmado no gateway
    //    (fallback para o corpo do evento apenas quando o payment omite o
    //    campo — o status já foi reconfirmado acima).
    const reference =
      payment.externalReference ?? this.externalReferenceDoPayload(payload)
    let pedidoId = this.pedidoIdDaExternalReference(reference)
    if (pedidoId === null) {
      // Vínculo alternativo (tarefa 1268/S4): pagamento de assinatura cujo
      // external_reference não chega na entrega — o prepayment_id (id da
      // assinatura) confirmado no payment casa com pedidos.assinatura_id.
      // Sem nenhum vínculo reconhecido, o evento segue 200 sem efeito.
      const preapprovalId =
        payment.preapprovalId ?? this.preapprovalIdDoPayload(payload)
      if (!preapprovalId) {
        return { received: true }
      }
      pedidoId = await this.pedidoIdDaAssinatura(preapprovalId)
      if (pedidoId === null) {
        return { received: true }
      }
    }

    // 5) Transição idempotente por UPDATE condicional.
    const alterado = await this.marcarPedidoPago(pedidoId, payment.id || dataId)
    if (alterado) {
      this.logger.log(`Pedido ${pedidoId} movido para 'pago' via webhook`)
      // E-mail de 'pagamento confirmado' (tarefa 1158 — R2): SOMENTE na
      // primeira transição (o UPDATE condicional já garante 1 e-mail mesmo
      // com webhook duplicado; redelivery cai em duplicate). Dados do
      // cliente (nome/e-mail/token) lidos do banco APENAS aqui; fire-and-
      // forget — o webhook responde 200 imediato e o serviço nunca lança (R3).
      void this.enviarEmailPagamento(pedidoId)
        .catch((erro) =>
          this.logger.error(
            `E-mail de pagamento do pedido ${pedidoId} falhou (sem efeito no fluxo): ${erro instanceof Error ? erro.name : "erro"}`,
          ),
        )
      // Ingest de conhecimento (macro #10, posição 6/11): SOMENTE na primeira
      // transição (redelivery cai em duplicate e não re-dispara). Fire-and-
      // forget: o webhook responde 200 imediato — extração lenta ou falha de
      // arquivo jamais vira 500 para o PSP (`processarPedido` nunca lança; o
      // .catch é o cinto para rejeições inesperadas de infraestrutura).
      void this.ingest
        ?.processarPedido(pedidoId)
        .catch((erro) =>
          this.logger.error(
            `Ingest do pedido ${pedidoId} falhou ao iniciar: ${erro instanceof Error ? erro.name : "erro"}`,
          ),
        )
      // Provisionamento pós-pagamento (macro #10, posição 7/11 — subtarefa 2):
      // kick fire-and-forget SOMENTE na primeira transição (mesmo ponto do
      // ingest; duplicate não re-dispara). O worker reivindicou por UPDATE
      // condicional (kick ∥ reconciliação jamais duplica agente) e
      // `processarPedido` nunca lança — o .catch é o cinto.
      void this.provisionamento
        ?.processarPedido(pedidoId)
        .catch((erro) =>
          this.logger.error(
            `Gatilho do provisionamento do pedido ${pedidoId} falhou ao iniciar: ${erro instanceof Error ? erro.name : "erro"}`,
          ),
        )
      // Crédito ao dono do cupom (tarefa 1269/S3 — C5): lançamentos em
      // `cupons_creditos` SOMENTE na primeira transição — o UPDATE condicional
      // acima é o guard de «1× por venda» (redelivery cai em duplicate e
      // jamais re-dispara aqui); ainda assim a geração é idempotente por
      // (pedido, tipo, mês). Awaited: o ledger é local (sem PSP) e falha de
      // crédito jamais vira 500 ao PSP — o erro é logado para recuperação
      // humana (a transição paga já está registrada e seus efeitos seguem).
      if (this.cuponsCredito) {
        const dataVenda = this.parseDataIso(
          payment.dateApproved ?? payment.dateCreated,
        )
        try {
          await this.cuponsCredito.gerarCreditosPrimeiraVenda(
            dataVenda ? { pedidoId, dataVenda } : { pedidoId },
          )
        } catch (erro) {
          this.logger.error(
            `Créditos do cupom do pedido ${pedidoId} falharam ao gerar (sem efeito na transição): ${erro instanceof Error ? erro.message : "erro"}`,
          )
        }
      }
      return { received: true }
    }
    // 5b) Renovação de assinatura (tarefa 1268/S4): payment RECONFIRMADO
    //     approved num pedido que já está pago/provisionado/entregue
    //     (transição afetou 0 linhas). Com vínculo de assinatura real, o ciclo
    //     entra no razão `pagamentos_pedido` (idempotente por payment_id_mp) e
    //     o estado da assinatura avança — SEMPRE sem tocar `pedidos.status`
    //     (selo R9 intacto: nada aqui re-dispara e-mail/ingest/kick). Sem
    //     vínculo, redelivery do payment que fechou o pedido ou colisão no
    //     unique, o comportamento é o duplicate de sempre (200 sem efeito).
    const renovacao = await this.registrarRenovacaoAssinatura(
      pedidoId,
      payment.id || dataId,
      payment,
    )
    if (renovacao === "lancado") {
      return { received: true }
    }
    return { received: true, duplicate: true }
  }

  /**
   * Estorno/chargeback reconfirmado no PSP (tarefa 1269/S3 — C5): cancela os
   * lançamentos de crédito do pedido via UPDATE condicional (redelivery afeta
   * 0 linhas; resgates pagos NÃO são revertidos automaticamente — decisão).
   * Sem vínculo `external_reference` reconhecido ou sem service de créditos
   * (specs posicionais) o evento é 200 sem efeito. 401/403 no getPayment
   * alertam a Global e encerram o loop inútil como na transição paga; demais
   * erros de gateway propagam 500 para provocar redelivery.
   */
  private async tratarEventoEstorno(
    dataId: string,
    payload: Record<string, unknown>,
    tipo: string,
  ): Promise<{ received: true }> {
    let payment: BillingPayment
    try {
      payment = await this.gateway.getPayment(dataId)
    } catch (erro) {
      if (erro instanceof MercadoPagoApiError && (erro.status === 401 || erro.status === 403)) {
        await this.alertarWebhookSemReconfirmacao(dataId, payload, erro.status)
        return { received: true }
      }
      throw erro
    }
    if (payment.status !== "refunded" && payment.status !== "charged_back") {
      return { received: true }
    }
    const reference =
      payment.externalReference ?? this.externalReferenceDoPayload(payload)
    const pedidoId = this.pedidoIdDaExternalReference(reference)
    if (pedidoId === null || !this.cuponsCredito) {
      return { received: true }
    }
    const motivo = `${tipo === "payment.charged_back" ? "Chargeback" : "Estorno"} confirmado no PSP (payment ${payment.id || dataId})`
    const { cancelados } = await this.cuponsCredito.estornarCreditosPedido({
      pedidoId,
      motivo,
    })
    this.logger.log(
      `Pedido ${pedidoId}: ${cancelados} crédito(s) de cupom cancelado(s) por ${tipo} (redelivery não duplica)`,
    )
    return { received: true }
  }

  /**
   * Alerta explícito à Global quando a reconfirmação do webhook é bloqueada
   * por credencial recusada no PSP (HTTP 401/403 no getPayment). O pedido NÃO
   * é transicionado (regra inegociável: somente getPayment confirma verdade)
   * e permanece em 'aguardando_pagamento' até nova entrega do PSP ou ação
   * humana informada pelo alerta. Padrão do worker de provisionamento:
   * persistir em `alertas_falha` ANTES da notificação (REQ-NF-002; a tabela é
   * sem FK justamente para o alerta sobreviver sem pedido resolvido) e nunca
   * lançar — falha de BD/Telegram termina apenas em log, preservando o 200
   * devolvido ao PSP.
   */
  private async alertarWebhookSemReconfirmacao(
    dataId: string,
    payload: Record<string, unknown>,
    statusHttp: number,
  ): Promise<void> {
    const reference = this.externalReferenceDoPayload(payload)
    const pedidoId = this.pedidoIdDaExternalReference(reference)
    const mensagem =
      `Webhook da vitrine: getPayment(${dataId}) respondeu HTTP ${String(statusHttp)} ` +
      `(credencial recusada) — pagamento não confirmável, pedido NÃO transicionado. ` +
      `payment_id=${dataId}; external_reference=${reference ?? "ausente"}`
    this.logger.error(`[ALERTA-GLOBAL] ${mensagem}`)
    try {
      const db = await this.vitrine.obterDbProjeto()
      await db.insert(alertasFalhas).values({
        pedidoId,
        agenteId: null,
        origem: "pagamento",
        classe: "permanente",
        mensagem,
        resolvido: false,
      })
    } catch (erroPersistencia) {
      this.logger.error(
        `Falha ao persistir alerta do webhook (payment ${dataId}): ` +
          (erroPersistencia instanceof Error ? erroPersistencia.name : "erro"),
      )
    }
    void this.alertas
      ?.send(
        `🚨 Vitrine IA: webhook chegou mas o getPayment do pagamento ${dataId} falhou com ` +
          `HTTP ${String(statusHttp)} (credencial PSP recusada). ` +
          `external_reference=${reference ?? "ausente"}; o pedido permanece aguardando_pagamento. ` +
          `Verificar credencial/rotação no painel do PSP.`,
      )
      .catch((erroAlerta) =>
        this.logger.error(
          `Falha ao alertar a Global sobre o payment ${dataId}: ` +
            (erroAlerta instanceof Error ? erroAlerta.name : "erro"),
        ),
      )
  }

  /** Id do pedido a partir do external_reference do evento; null fora do formato. */
  private pedidoIdDaExternalReference(reference: string | undefined): number | null {
    if (!reference?.startsWith(VITRINE_EXTERNAL_REFERENCE_PREFIXO)) return null
    const pedidoId = Number(reference.slice(VITRINE_EXTERNAL_REFERENCE_PREFIXO.length))
    return Number.isInteger(pedidoId) && pedidoId > 0 ? pedidoId : null
  }

  /**
   * E-mail de 'pagamento confirmado' (tarefa 1158): carrega os dados do
   * cliente (nome/e-mail/token/plano) e dispara a notificação. Nunca lança
   * (R3) — qualquer falha de leitura/disparo termina em log. Chamado só no
   * caminho de transição real (affectedRows=1).
   */
  private async enviarEmailPagamento(pedidoId: number): Promise<void> {
    const db = await this.vitrine.obterDbProjeto()
    const linha = (
      await db
        .select({
          nomeContato: pedidos.nomeContato,
          email: pedidos.email,
          tokenAcompanhamento: pedidos.tokenAcompanhamento,
          planoNome: planosTable.nome,
        })
        .from(pedidos)
        .innerJoin(planosTable, eq(planosTable.id, pedidos.planoId))
        .where(eq(pedidos.id, pedidoId))
        .limit(1)
    ).at(0)
    if (!linha) return
    await this.emails?.enviarMudancaStatus({
      nomeContato: String(linha.nomeContato),
      email: String(linha.email),
      planoNome: String(linha.planoNome),
      novoStatus: "pago",
      token: String(linha.tokenAcompanhamento),
      baseWeb: this.env.vitrineWebBaseUrl,
    })
  }

  /** Nome do plano do pedido (para o resumo dos e-mails de status). */
  private async planoNomeParaEmail(pedidoId: number): Promise<string> {
    try {
      const db = await this.vitrine.obterDbProjeto()
      const linha = (
        await db
          .select({ planoNome: planosTable.nome })
          .from(pedidos)
          .innerJoin(planosTable, eq(planosTable.id, pedidos.planoId))
          .where(eq(pedidos.id, pedidoId))
          .limit(1)
      ).at(0)
      return linha ? String(linha.planoNome) : ""
    } catch {
      return ""
    }
  }

  /**
   * Preço do plano para o resumo do e-mail de confirmação (tarefa 1158):
   * pricing single-source (`plano_produto_slug` → `core.planos_produto`,
   * mesmo lookup do card público). Slug de teste/ausente/inativo → null
   * (resumo sem valor — o pedido continua criável; a cobrança no checkout
   * segue as regras próprias).
   */
  private async precoDoPlanoParaEmail(
    slug: string | null,
  ): Promise<{ precoMensal: number; precoSetup: number | null } | null> {
    if (slug === null || ehSlugDeTeste(slug)) return null
    try {
      const mapa = await this.vitrine.obterPrecosPlanosProduto([slug])
      const preco = mapa.get(slug)
      if (preco == null || !preco.ativo || !Number.isFinite(preco.precoCentavos)) return null
      return {
        precoMensal: preco.precoCentavos / 100,
        precoSetup: preco.setupCentavos == null ? null : preco.setupCentavos / 100,
      }
    } catch {
      return null
    }
  }

  /**
   * UPDATE condicional: só avança para 'pago' quem está em
   * 'criado'/'aguardando_pagamento'. affectedRows=0 (redelivery, pedido já
   * pago, status posterior) não produz transição.
   */
  private async marcarPedidoPago(pedidoId: number, paymentId: string): Promise<boolean> {
    const db = await this.vitrine.obterDbProjeto()
    const [resultado] = await db
      .update(pedidos)
      .set({ status: "pago", pagamentoId: paymentId })
      .where(
        and(
          eq(pedidos.id, pedidoId),
          inArray(pedidos.status, ["criado", "aguardando_pagamento"]),
        ),
      )
    return Number((resultado as { affectedRows?: number } | undefined)?.affectedRows ?? 0) > 0
  }

  /**
   * Parcela zero paga por cupom (1269/S2 — decisão: PULAR Mercado Pago).
   * Nenhuma chamada a customer/preferência/preapproval acontece; o pedido é
   * marcado pago pelo MESMO padrão de UPDATE condicional de marcarPedidoPago
   * (corrida/webhook que já pagou afeta 0 linhas → 409 claro, nunca dupla
   * transição), com `origem_pagamento='cupom'` e `pagamento_id` NULO (nenhuma
   * cobrança existiu). Os efeitos da primeira transição paga (e-mail, ingest,
   * kick de provisionamento) disparam exatamente como no webhook — o worker
   * varre `status='pago'` e provisiona direto.
   */
  private async finalizarCheckoutPorCupom(
    token: string,
    pedidoId: number,
  ): Promise<VitrineCheckoutCupomPagoResposta> {
    const db = await this.vitrine.obterDbProjeto()
    const [resultado] = await db
      .update(pedidos)
      .set({ status: "pago", origemPagamento: "cupom" })
      .where(
        and(
          eq(pedidos.tokenAcompanhamento, token),
          inArray(pedidos.status, ["criado", "aguardando_pagamento"]),
        ),
      )
    const alterado =
      Number((resultado as { affectedRows?: number } | undefined)?.affectedRows ?? 0) > 0
    if (!alterado) {
      throw new ConflictException(
        "Checkout indisponível: este pedido não está aguardando pagamento.",
      )
    }
    this.logger.log(`Pedido ${pedidoId} pago por cupom — PSP pulado (1269/S2)`)
    void this.enviarEmailPagamento(pedidoId)
      .catch((erro) =>
        this.logger.error(
          `E-mail de pagamento do pedido ${pedidoId} falhou (sem efeito no fluxo): ${erro instanceof Error ? erro.name : "erro"}`,
        ),
      )
    void this.ingest
      ?.processarPedido(pedidoId)
      .catch((erro) =>
        this.logger.error(
          `Ingest do pedido ${pedidoId} falhou ao iniciar: ${erro instanceof Error ? erro.name : "erro"}`,
        ),
      )
    void this.provisionamento
      ?.processarPedido(pedidoId)
      .catch((erro) =>
        this.logger.error(
          `Gatilho do provisionamento do pedido ${pedidoId} falhou ao iniciar: ${erro instanceof Error ? erro.name : "erro"}`,
        ),
      )
    // Crédito ao dono no caminho parcela-zero (tarefa 1269/S3 — C5): mesmo
    // guard de transição única — o UPDATE condicional acima afetou 1 linha e
    // corrida duplicada lança 409 antes daqui. A receita efetiva aqui é ZERO
    // por definição (o cupom cobriu a parcela), então o ledger nasce vazio —
    // «cupom 100% ⇒ crédito 0» é regra testada; a chamada explícita registra
    // a origem e mantém os dois caminhos de primeira transição simétricos.
    // Falha de crédito jamais bloqueia a compra paga por cupom.
    if (this.cuponsCredito) {
      try {
        await this.cuponsCredito.gerarCreditosPrimeiraVenda({ pedidoId })
      } catch (erro) {
        this.logger.error(
          `Créditos do cupom do pedido ${pedidoId} falharam no checkout parcela-zero (sem efeito na venda): ${erro instanceof Error ? erro.message : "erro"}`,
        )
      }
    }
    return this.respostaCheckoutCupomPago()
  }

  /** Corpo único da resposta "venda paga por cupom" (1269/S2). */
  private respostaCheckoutCupomPago(): VitrineCheckoutCupomPagoResposta {
    return vitrineCheckoutCupomPagoRespostaSchema.parse({
      status: "pago",
      vendaPagaPorCupom: true,
      origemPagamento: "cupom",
      mensagem:
        "Cupom cobriu o valor total da parcela — pagamento dispensado. " +
        "O provisionamento começou.",
    })
  }

  /**
   * Base do plano em CENTAVOS para o motor de cupons (1269/S2) — o mesmo
   * lookup pricing-ssot do card público; slug ausente/de teste/inativo ou
   * preço não finito → null (o desconto previsto na criação é 0 e o checkout
   * recalcula pelo snapshot quando a base existir).
   */
  private async baseDoPlanoEmCentavos(
    slug: string | null,
  ): Promise<{ setupCentavos: number; mensalCentavos: number } | null> {
    if (slug === null || ehSlugDeTeste(slug)) return null
    try {
      const mapa = await this.vitrine.obterPrecosPlanosProduto([slug])
      const preco = mapa.get(slug)
      if (preco == null || !preco.ativo || !Number.isFinite(preco.precoCentavos)) return null
      return { setupCentavos: preco.setupCentavos ?? 0, mensalCentavos: preco.precoCentavos }
    } catch {
      return null
    }
  }

  /**
   * Lançamento mensal idempotente da renovação (tarefa 1268/S4 — R2/R3).
   * Só produz efeito quando: o pedido está na família 'pago' (jamais
   * 'criado'/'aguardando_pagamento'/'falha'), tem `assinatura_id` real (legado
   * e pagamento avulso nunca geram lançamento), o payment reconfirmado não é
   * o que fechou o pedido (redelivery da primeira aprovação) e o vínculo,
   * quando informado, casa com a assinatura do pedido. A inserção no razão é
   * um upsert pela UNIQUE `payment_id_mp`: redelivery → affectedRows ≠ 1 →
   * nenhum incremento. Na primeira inserção, `pedidos` ganha meses_pagos+1,
   * proxima_cobranca (do preapproval no PSP; fallback = data + ciclo) e
   * status_assinatura 'ativa' limpando a inadimplência — NUNCA sobre
   * 'cancelada'. `pedidos.status` não é tocado em nenhum caminho.
   *
   * `origem` registra quem escreveu o lançamento no razão (tarefa 1268/S5 —
   * R4): o webhook usa 'webhook' (default, comportamento S4 byte-idêntico) e
   * o reconciliador de assinaturas usa 'reconciler'; as travas são as mesmas.
   */
  private async registrarRenovacaoAssinatura(
    pedidoId: number,
    paymentId: string,
    payment: BillingPayment,
    origem: "webhook" | "reconciler" = "webhook",
  ): Promise<"lancado" | "sem-efeito"> {
    const db = await this.vitrine.obterDbProjeto()
    const linha = (
      await db
        .select({
          status: pedidos.status,
          assinaturaId: pedidos.assinaturaId,
          pagamentoId: pedidos.pagamentoId,
          mesesPagos: pedidos.mesesPagos,
          statusAssinatura: pedidos.statusAssinatura,
          ciclo: pedidos.ciclo,
          planoProdutoSlug: planosTable.planoProdutoSlug,
        })
        .from(pedidos)
        .innerJoin(planosTable, eq(planosTable.id, pedidos.planoId))
        .where(eq(pedidos.id, pedidoId))
        .limit(1)
    ).at(0)
    if (!linha) return "sem-efeito"
    if (
      linha.status !== "pago" &&
      linha.status !== "provisionando" &&
      linha.status !== "entregue"
    ) {
      return "sem-efeito"
    }
    const assinaturaId =
      typeof linha.assinaturaId === "string" && linha.assinaturaId !== ""
        ? linha.assinaturaId
        : null
    if (!assinaturaId) return "sem-efeito"
    if (payment.preapprovalId && payment.preapprovalId !== assinaturaId) {
      return "sem-efeito"
    }
    if (paymentId === linha.pagamentoId) return "sem-efeito"

    // Valor do lançamento: SEMPRE o payment reconfirmado; sem valor no
    // payment (raro — anomalia de resposta), cai para a recorrência do plano
    // no ciclo do pedido (pricing-ssot). Sem nenhum dos dois, o lançamento é
    // adiado com erro em log: o redelivery do PSP e o reconciliador (R4)
    // recuperam — dinheiro nunca se registra com valor inventado.
    let valorCentavos: number | null = payment.transactionAmountInCents ?? null;
    if (valorCentavos == null || !Number.isFinite(valorCentavos) || valorCentavos <= 0) {
      valorCentavos = await this.valorRecorrenteDoPlano(
        typeof linha.planoProdutoSlug === "string" ? linha.planoProdutoSlug : "",
        linha.ciclo,
      )
    }
    if (valorCentavos == null || !Number.isFinite(valorCentavos) || valorCentavos <= 0) {
      this.logger.error(
        `Pedido ${pedidoId}: renovação sem valor reconfirmado no payment ${paymentId} e sem preço de plano — lançamento adiado (redelivery/reconciliador recupera)`,
      )
      return "sem-efeito"
    }

    const dataPagamento =
      this.parseDataIso(payment.dateApproved ?? payment.dateCreated) ?? new Date()
    // Competência do mês em UTC-meia-noite: a coluna `date` do drizzle exige
    // Date e o dia é irrelevante para o fluxo (tarefa 1268/S1).
    const referenciaMes = new Date(
      Date.UTC(
        dataPagamento.getUTCFullYear(),
        dataPagamento.getUTCMonth(),
        dataPagamento.getUTCDate(),
      ),
    )
    const existentes = await db
      .select({ instalamento: pagamentosPedido.instalamento })
      .from(pagamentosPedido)
      .where(eq(pagamentosPedido.pedidoId, pedidoId))
      .limit(1000)
    const instalamento = existentes.reduce(
      (max, l) => Math.max(max, Number(l.instalamento) || 0),
      0,
    ) + 1

    const [cabecalho] = await db
      .insert(pagamentosPedido)
      .values({
        pedidoId,
        instalamento,
        referenciaMes,
        valorCentavos: Math.round(valorCentavos),
        paymentIdMp: paymentId,
        origem,
        status: "aprovado",
        dataPagamento,
      })
      .onDuplicateKeyUpdate({ set: { status: "aprovado" } })
    const afetadas = Number(
      (cabecalho as { affectedRows?: number } | undefined)?.affectedRows ?? 0,
    )
    if (afetadas !== 1) {
      // Redelivery de renovação: a UNIQUE payment_id_mp segurou o duplicado.
      return "sem-efeito"
    }

    const proximaCobranca = await this.proximaCobrancaDaAssinatura(
      assinaturaId,
      dataPagamento,
      linha.ciclo,
    )
    const cancelada = linha.statusAssinatura === "cancelada"
    await db
      .update(pedidos)
      .set({
        mesesPagos: Number(linha.mesesPagos ?? 0) + 1,
        proximaCobranca,
        // Regularização reativa (R5): 'ativa' + limpa a inadimplência — só
        // quando o estado não é 'cancelada' (jamais reativa cancelada).
        ...(cancelada
          ? {}
          : { statusAssinatura: "ativa" as const, inadimplenteDesde: null }),
      })
      .where(
        and(
          eq(pedidos.id, pedidoId),
          inArray(pedidos.status, ["pago", "provisionando", "entregue"]),
        ),
      )
    this.logger.log(
      `Pedido ${pedidoId}: ciclo ${instalamento} da assinatura lançado via ${origem} (payment ${paymentId}, ${String(valorCentavos)} centavos)`,
    )
    // Reativação automática (tarefa 1268/S6 — R5): o lançamento aprovado que
    // acabou de limpar a inadimplência ('inadimplente' → 'ativa' logo acima)
    // devolve o atendente ao ar. Fire-and-forget: o estado de cobrança já
    // está garantido no DB; se o console falhar, o ciclo S6 re-tenta e o
    // GET idempotente evita escrita duplicada. 'cancelada' nunca reativa.
    if (!cancelada && linha.statusAssinatura === "inadimplente") {
      void this.inadimplencia?.reativarAposRegularizacao(pedidoId)
    }
    return "lancado"
  }

  /**
   * Entrada do reconciliador de assinaturas (tarefa 1268/S5 — R4). Lança no
   * razão um ciclo RECONFIRMADO no PSP (payment vindo de getPayment — nunca
   * de lista ou corpo de evento) com origem 'reconciler'. Mesmas travas do
   * webhook: idempotência pela UNIQUE `payment_id_mp` (executar 2× ≡ 1×),
   * meses_pagos+1/proxima_cobranca apenas em inserção nova, jamais reativa
   * 'cancelada' e jamais toca `pedidos.status`.
   */
  async lancarCicloAssinaturaReconciliado(
    pedidoId: number,
    payment: BillingPayment,
  ): Promise<"lancado" | "sem-efeito"> {
    return this.registrarRenovacaoAssinatura(pedidoId, payment.id, payment, "reconciler")
  }

  /** Pedido cujo assinatura_id casa com o preapproval confirmado no PSP. */
  private async pedidoIdDaAssinatura(assinaturaId: string): Promise<number | null> {
    const db = await this.vitrine.obterDbProjeto()
    const linha = (
      await db
        .select({ id: pedidos.id })
        .from(pedidos)
        .where(eq(pedidos.assinaturaId, assinaturaId))
        .limit(1)
    ).at(0)
    const id = Number(linha?.id)
    return Number.isInteger(id) && id > 0 ? id : null
  }

  /**
   * Próxima cobrança do ciclo: a fonte é o preapproval no PSP (reconfirmado);
   * indisponível/sem dados → fallback determinístico data do pagamento +
   * duração do ciclo (anual = 12 meses).
   */
  private async proximaCobrancaDaAssinatura(
    assinaturaId: string,
    base: Date,
    ciclo: "mensal" | "anual",
  ): Promise<Date> {
    try {
      const estado = await this.gateway.getPreapprovalState?.(assinaturaId)
      const parseada = this.parseDataIso(estado?.nextPaymentDate)
      if (parseada) return parseada
    } catch (erro) {
      this.logger.error(
        `Próxima cobrança indisponível no PSP (pedido assinatura ${assinaturaId}): ${erro instanceof Error ? erro.name : "erro"} — usado fallback de ciclo`,
      )
    }
    return somarMeses(base, ciclo === "anual" ? 12 : 1)
  }

  /** Recorrência do plano em centavos (fallback do valor do lançamento). */
  private async valorRecorrenteDoPlano(
    slug: string,
    ciclo: "mensal" | "anual",
  ): Promise<number | null> {
    const precos = await this.precoDoPlanoParaEmail(slug)
    if (!precos) return null
    const mensal = Math.round(precos.precoMensal * 100)
    if (!Number.isFinite(mensal) || mensal <= 0) return null
    return ciclo === "anual" ? mensal * 12 : mensal
  }

  /** Data ISO interpretável (date_approved/date_created/next_payment_date). */
  private parseDataIso(valor: string | undefined | null): Date | null {
    if (valor == null || valor === "") return null
    const data = new Date(valor)
    return Number.isNaN(data.getTime()) ? null : data
  }

  /** preapproval/prepayment id no corpo do evento (fallback simétrico à referência). */
  private preapprovalIdDoPayload(payload: Record<string, unknown>): string | undefined {
    const data = this.isRecord(payload.data) ? payload.data : undefined
    for (const candidata of [
      payload.preapproval_id,
      payload.prepayment_id,
      data?.preapproval_id,
      data?.prepayment_id,
    ]) {
      if (typeof candidata === "string" && candidata.trim() !== "") return candidata.trim()
      if (typeof candidata === "number" && Number.isFinite(candidata)) return String(candidata)
    }
    return undefined
  }

  /** data do evento (ou id raiz) — extração idêntica ao billing do motor. */
  private webhookDataId(payload: unknown): string | undefined {
    if (!this.isRecord(payload)) return undefined
    const data = this.isRecord(payload.data) ? payload.data : undefined
    const id = data?.id ?? payload.id
    return typeof id === "string" || typeof id === "number" ? String(id) : undefined
  }

  /** Tipo canônico do evento (payment.updated/payment.approved/...). */
  private webhookType(payload: Record<string, unknown>): string | undefined {
    const type = typeof payload.type === "string" ? payload.type : undefined
    const action = typeof payload.action === "string" ? payload.action : undefined
    if (type === "payment" && action?.startsWith("payment.")) return action
    if (type && action) return `${type}.${action}`
    return type ?? action
  }

  /** external_reference no corpo do evento (fallback pós-reconfirmação). */
  private externalReferenceDoPayload(payload: Record<string, unknown>): string | undefined {
    const data = this.isRecord(payload.data) ? payload.data : undefined
    const metadata = this.isRecord(payload.metadata)
      ? payload.metadata
      : data && this.isRecord(data.metadata)
        ? data.metadata
        : undefined
    for (const candidate of [payload.external_reference, data?.external_reference, metadata?.external_reference]) {
      if (typeof candidate === "string") return candidate
    }
    return undefined
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
  }
}
