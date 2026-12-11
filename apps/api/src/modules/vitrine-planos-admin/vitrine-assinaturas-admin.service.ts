/**
 * VitrineAssinaturasAdminService — superfície admin da tela de assinaturas
 * (tarefa 1268/S8 — R7). Três operações, todas sob a trilogia admin do
 * controller (JwtAuthGuard → ProjectScopeGuard → RolesGuard 'admin'):
 *
 * 1. `listarAssinaturas` — lista paginada a partir de pedidos COM assinatura
 *    (`assinatura_id IS NOT NULL` — o vínculo nasce no checkout; pedidos
 *    legado/avulso jamais aparecem). Cliente, plano, ciclo, status da
 *    assinatura, próxima cobrança, meses pagos e flag `atrasada`
 *    ('inadimplente' OU 'ativa' com `proxima_cobranca` vencida). O valor do
 *    ciclo é LIDO do core (`obterPrecosPlanosProduto`, pricing-ssot) só para
 *    exibição — nada de preço duplicado no projeto. O `token_acompanhamento`
 *    nunca sai da projeção SELECT.
 *
 * 2. `lancarPagamentoManual` — PIX avulso recebido fora do provedor: valida
 *    o mês em aberto e INSERE `pagamentos_pedido` com origem 'manual',
 *    `payment_id_mp = 'manual:<pedido>:<instalamento>'` (a UNIQUE real é a
 *    trava de corrida: repetir o lançamento → ER_DUP_ENTRY → 409 idempotente;
 *    mês com lançamento aprovado preexistente — webhook ou manual → 409
 *    claro ANTES de escrever). Auditável: `motivo` obrigatório, `lancado_por`
 *    = identidade da sessão (id+nome do core), log no service. JAMAIS faz
 *    UPDATE de lançamento existente, jamais altera `pedidos.status` e NUNCA
 *    chama o PSP: `proxima_cobranca` cai na regra determinística de ciclo
 *    (`somarMeses`, a mesma do fallback S4) e 'inadimplente' → 'ativa' com
 *    reativação do console ACIONADA via S6 (fire-and-forget — o ciclo S6
 *    re-tenta se o console falhar).
 *
 * 3. Comprovantes — upload multipart e preview do binário pelo MÓDULO DE
 *    ASSETS existente: a linha nasce na tabela `assets` do projeto do mesmo
 *    formato canônico (tipo/hash/origem/tema) e o binário é gravado no
 *    módulo de storage da plataforma sob a chave `asset/<id>/<arquivo>`
 *    (`StorageService.gravarAsset`) — nenhum fs direto, nenhuma tabela nova
 *    própria. `url`/`hash`/`mime`/`nome`/`byte_size` são campos de fluxo do
 *    escopo CRUD (o painel lê, nunca forja).
 */
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common"
import { createHash } from "node:crypto"
import { Readable } from "node:stream"
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm"
import {
  vitrineAssinaturaAdminItemSchema,
  vitrineLancamentoManualInputSchema,
  type VitrineAssinaturaAdminItem,
  type VitrineAssinaturaAdminLista,
  type VitrineAssinaturaStatus,
  type VitrineComprovanteAsset,
  type VitrineComprovanteConteudo,
  type VitrineLancamentoManualResposta,
} from "@biblioteca-global/shared"
import {
  assets,
  pagamentosPedido,
  pedidos,
  planos,
} from "../../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/schema"
import { CORE_DB, type CoreDb } from "../../database/database.module"
import { usuarios } from "../../../../../database/schema"
import { limiteUploadVitrineBytes } from "../vitrine-publica/vitrine-pedidos.constantes"
import type { ArquivoVitrineMultipart } from "../vitrine-publica/vitrine-pedidos.service"
import { somarMeses } from "../vitrine-publica/vitrine-pedidos.service"
import { VitrinePublicaService } from "../vitrine-publica/vitrine-publica.service"
import { VitrineAssinaturasInadimplenciaService } from "../vitrine-publica/vitrine-assinaturas-inadimplencia.service"
import { StorageService } from "../storage/storage.service"

type Registro = Record<string, unknown>

/** Páginas da lista admin (R7): default 20, teto 100 por página. */
const PAGE_SIZE_PADRAO = 20
const PAGE_SIZE_MAXIMO = 100
/**
 * Teto da varredura de assinaturas (lista em memória p/ ordenar atrasadas
 * primeiro e paginar — projeto single-tenant de escala conhecida; pedido com
 * assinatura além disso simplesmente não entra na janela e o log avisa).
 */
const LIMITE_VARREDURA = 1000

/** MIMEs aceitos para comprovante (R7) — imagem de PIX ou PDF do extrato. */
const MIME_COMPROVANTE: Record<string, "imagem" | "outro"> = {
  "image/png": "imagem",
  "image/jpeg": "imagem",
  "image/webp": "imagem",
  "application/pdf": "outro",
}

/** Meses do ciclo para `somarMeses` (mensal = 1, anual = 12 — regra vigente). */
function mesesDoCiclo(ciclo: unknown): number {
  return ciclo === "anual" ? 12 : 1
}

/** Chave de competência 'AAAA-MM' em UTC a partir de Date (tolera string). */
function chaveMes(valor: unknown): string | null {
  const data = valor instanceof Date ? valor : typeof valor === "string" ? new Date(valor) : null
  if (!data || Number.isNaN(data.getTime())) return null
  const ano = String(data.getUTCFullYear())
  const mes = String(data.getUTCMonth() + 1).padStart(2, "0")
  return `${ano}-${mes}`
}

/** 'AAAA-MM' → Date UTC-meia-noite do primeiro dia (competência gravável). */
function dateDoMes(valor: string): Date {
  const [ano, mes] = valor.split("-").map(Number)
  return new Date(Date.UTC(Number(ano), Number(mes) - 1, 1))
}

/** Date/timestamp drizzle → Date (null quando ausente/inválida). */
function comoData(valor: unknown): Date | null {
  if (valor instanceof Date) return Number.isNaN(valor.getTime()) ? null : valor
  if (typeof valor === "string" && valor !== "") {
    const data = new Date(valor)
    return Number.isNaN(data.getTime()) ? null : data
  }
  return null
}

@Injectable()
export class VitrineAssinaturasAdminService {
  private readonly logger = new Logger(VitrineAssinaturasAdminService.name)

  constructor(
    private readonly vitrine: VitrinePublicaService,
    @Inject(CORE_DB) private readonly coreDb: CoreDb,
    private readonly inadimplencia: VitrineAssinaturasInadimplenciaService,
    private readonly storage: StorageService,
  ) {}

  // ==========================================================================
  // Lista (R7)
  // ==========================================================================

  /**
   * Lista paginada de assinaturas. `query` chega como strings do Express;
   * valores inválidos respondem 400 claro (ferramenta admin não adivinha
   * paginação). `somenteAtrasadas` aceita '1'/'true'/'sim'.
   */
  async listarAssinaturas(query: unknown): Promise<VitrineAssinaturaAdminLista> {
    const params = (query ?? {}) as Record<string, unknown>
    const page = this.lerInteiroPositivo(params.page, 1, "page")
    const pageSize = Math.min(
      this.lerInteiroPositivo(params.pageSize, PAGE_SIZE_PADRAO, "pageSize"),
      PAGE_SIZE_MAXIMO,
    )
    const somenteAtrasadas = ["1", "true", "sim"].includes(
      String(params.somenteAtrasadas ?? "").toLowerCase(),
    )
    if (params.somenteAtrasadas !== undefined && !["1", "true", "false", "sim", "nao", ""].includes(
      String(params.somenteAtrasadas).toLowerCase(),
    )) {
      throw new BadRequestException("somenteAtrasadas deve ser um booleano ('true'/'false')")
    }

    const db = await this.vitrine.obterDbProjeto()
    const agora = new Date()
    const linhas = (await db
      .select({
        id: pedidos.id,
        nomeNegocio: pedidos.nomeNegocio,
        nomeContato: pedidos.nomeContato,
        email: pedidos.email,
        ciclo: pedidos.ciclo,
        status: pedidos.status,
        statusAssinatura: pedidos.statusAssinatura,
        proximaCobranca: pedidos.proximaCobranca,
        mesesPagos: pedidos.mesesPagos,
        planoNome: planos.nome,
        planoProdutoSlug: planos.planoProdutoSlug,
      })
      .from(pedidos)
      .innerJoin(planos, eq(planos.id, pedidos.planoId))
      .where(isNotNull(pedidos.assinaturaId))
      .orderBy(desc(pedidos.id))
      .limit(LIMITE_VARREDURA)) as Registro[]

    // Preço de EXIBIÇÃO vem do core (pricing-ssot) — join só leitura, um
    // round-trip por slug distinto da varredura; nada é regravado aqui.
    const precos = await this.vitrine.obterPrecosPlanosProduto(
      linhas
        .map((l) => (typeof l.planoProdutoSlug === "string" ? l.planoProdutoSlug : ""))
        .filter((s) => s.length > 0),
    )

    const itens: VitrineAssinaturaAdminItem[] = linhas.map((linha) => {
      const proxima = comoData(linha.proximaCobranca)
      const statusAssinatura =
        linha.statusAssinatura === "ativa" ||
        linha.statusAssinatura === "inadimplente" ||
        linha.statusAssinatura === "cancelada" ||
        linha.statusAssinatura === "expirada"
          ? (linha.statusAssinatura as VitrineAssinaturaStatus)
          : null
      const atrasada =
        statusAssinatura === "inadimplente" ||
        (statusAssinatura === "ativa" && proxima !== null && agora.getTime() > proxima.getTime())
      const slug = typeof linha.planoProdutoSlug === "string" ? linha.planoProdutoSlug : ""
      const preco = slug ? precos.get(slug) : undefined
      const mensal =
        typeof preco?.precoCentavos === "number" && Number.isFinite(preco.precoCentavos) && preco.precoCentavos >= 0
          ? Math.round(preco.precoCentavos)
          : null
      const valorCicloCentavos = mensal === null ? null : linha.ciclo === "anual" ? mensal * 12 : mensal
      return vitrineAssinaturaAdminItemSchema.parse({
        pedidoId: Number(linha.id),
        nomeNegocio: String(linha.nomeNegocio ?? ""),
        nomeContato: String(linha.nomeContato ?? ""),
        email: String(linha.email ?? ""),
        ciclo: linha.ciclo === "anual" ? "anual" : "mensal",
        statusPedido: String(linha.status ?? ""),
        planoNome: String(linha.planoNome ?? ""),
        planoProdutoSlug: slug || null,
        statusAssinatura,
        proximaCobranca: proxima ? proxima.toISOString() : null,
        mesesPagos: Number(linha.mesesPagos ?? 0) || 0,
        atrasada,
        valorCicloCentavos,
        valorDevidoCentavos: atrasada ? (valorCicloCentavos ?? 0) : 0,
      })
    })

    const filtrados = somenteAtrasadas ? itens.filter((i) => i.atrasada) : itens
    // Ordenação estável da tela: atrasadas primeiro, depois mais antiga
    // (próxima cobrança menor; sem data vai ao fim), depois id desc.
    filtrados.sort((a, b) => {
      if (a.atrasada !== b.atrasada) return a.atrasada ? -1 : 1
      if (a.proximaCobranca !== b.proximaCobranca) {
        if (a.proximaCobranca === null) return 1
        if (b.proximaCobranca === null) return -1
        return a.proximaCobranca < b.proximaCobranca ? -1 : 1
      }
      return b.pedidoId - a.pedidoId
    })
    const inicio = (page - 1) * pageSize
    return {
      itens: filtrados.slice(inicio, inicio + pageSize),
      total: filtrados.length,
      page,
      pageSize,
    }
  }

  private lerInteiroPositivo(valor: unknown, defaultValor: number, campo: string): number {
    if (valor === undefined || valor === "") return defaultValor
    const n = Number(valor)
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new BadRequestException(`\`${campo}\` deve ser um inteiro positivo`)
    }
    return n
  }

  // ==========================================================================
  // Lançamento manual (R7)
  // ==========================================================================

  /**
   * Registra mês pago de PIX avulso recebido fora do provedor. Idempotência
   * em duas camadas: verificação explícita da competência (mensagem clara
   * citando a origem do lançamento que ocupou o mês) + UNIQUE física
   * `payment_id_mp` contra corrida (409). Nenhum UPDATE de lançamento
   * existente; nenhuma chamada ao PSP. `usuarioId` (claims `sub`) é resolvido
   * no core para a trilha `lancado_por`.
   */
  async lancarPagamentoManual(
    corpo: unknown,
    usuarioId: number | null,
  ): Promise<VitrineLancamentoManualResposta> {
    const parsed = vitrineLancamentoManualInputSchema.safeParse(corpo)
    if (!parsed.success) {
      throw new BadRequestException({
        message: "Lançamento manual inválido: corrija os campos indicados.",
        issues: parsed.error.issues.map((i) => ({
          campo: i.path.join("."),
          message: i.message,
        })),
      })
    }
    const input = parsed.data
    const ator = await this.identificarUsuario(usuarioId)
    const db = await this.vitrine.obterDbProjeto()

    // ── 1) Pedido e estado de cobrança ─────────────────────────────────────
    const linha = (await db
      .select({
        id: pedidos.id,
        status: pedidos.status,
        ciclo: pedidos.ciclo,
        assinaturaId: pedidos.assinaturaId,
        statusAssinatura: pedidos.statusAssinatura,
        mesesPagos: pedidos.mesesPagos,
      })
      .from(pedidos)
      .where(eq(pedidos.id, input.pedidoId))
      .limit(1)) as Registro[]
    const pedido = linha.at(0)
    if (!pedido) throw new NotFoundException("Pedido não encontrado.")
    if (
      pedido.status !== "pago" &&
      pedido.status !== "provisionando" &&
      pedido.status !== "entregue"
    ) {
      throw new ConflictException(
        `O pedido está com status "${String(pedido.status)}" — lançamento manual aplica-se apenas a pedidos com pagamento aprovado (pago/provisionando/entregue).`,
      )
    }
    const assinaturaId =
      typeof pedido.assinaturaId === "string" && pedido.assinaturaId !== ""
        ? pedido.assinaturaId
        : null
    if (!assinaturaId) {
      throw new ConflictException(
        "Este pedido não possui assinatura de pagamento recorrente (legado/avulso) — nada para lançar.",
      )
    }
    if (pedido.statusAssinatura === "cancelada") {
      throw new ConflictException(
        "A assinatura deste pedido foi cancelada — renovações encerradas; lançamentos existentes permanecem válidos até o fim do ciclo (R6).",
      )
    }
    if (pedido.statusAssinatura === "expirada") {
      throw new ConflictException(
        "A assinatura deste pedido expirou (ciclo encerrado pelo reconciliador) — lançamento manual não reabre ciclos expirados.",
      )
    }

    // ── 2) Mês em aberto (trava do razão) ──────────────────────────────────
    const dataPagamento =
      input.dataPagamento === undefined
        ? new Date()
        : (comoData(input.dataPagamento) ?? null)
    if (dataPagamento === null) {
      throw new BadRequestException("dataPagamento inválida — use ISO datetime (ex.: 2026-12-11T12:00:00.000Z).")
    }
    const lancados = (await db
      .select({
        instalamento: pagamentosPedido.instalamento,
        referenciaMes: pagamentosPedido.referenciaMes,
        status: pagamentosPedido.status,
        origem: pagamentosPedido.origem,
      })
      .from(pagamentosPedido)
      .where(eq(pagamentosPedido.pedidoId, input.pedidoId))
      .limit(1000)) as Registro[]
    const maxInstalamento = lancados.reduce(
      (max, l) => Math.max(max, Number(l.instalamento) || 0),
      0,
    )
    const instalamentoAberto = maxInstalamento + 1
    if (input.instalamento !== undefined && input.instalamento !== instalamentoAberto) {
      throw new BadRequestException(
        `O ciclo em aberto deste pedido é o ${String(instalamentoAberto)} — lançamento para instalamento ${String(input.instalamento)} recusado (razão de ciclos é ordenado; mês já lançado não se repete).`,
      )
    }
    const mesClave = input.referenciaMes ?? chaveMes(dataPagamento)
    if (!mesClave) {
      throw new BadRequestException("Não foi possível determinar a competência do lançamento.")
    }
    const ocupante = lancados.find(
      (l) => l.status === "aprovado" && chaveMes(l.referenciaMes) === mesClave,
    )
    if (ocupante) {
      const origemTexto =
        ocupante.origem === "webhook"
          ? "webhook do provedor"
          : ocupante.origem === "reconciler"
            ? "reconciliador de assinaturas"
            : "outro lançamento manual"
      throw new ConflictException(
        `O mês ${mesClave} já tem cobrança aprovada (${origemTexto}, ciclo ${String(ocupante.instalamento)}) — lançamento duplicado recusado.`,
      )
    }

    // ── 3) Comprovante (asset) precisa existir antes de fechar o razão ─────
    if (input.assetComprovanteId !== undefined) {
      const asset = (await db
        .select({ id: assets.id })
        .from(assets)
        .where(eq(assets.id, input.assetComprovanteId))
        .limit(1)) as Registro[]
      if (!asset.at(0)) {
        throw new BadRequestException(
          `Comprovante inexistente (asset ${String(input.assetComprovanteId)}) — anexe o arquivo pelo upload de comprovantes antes de lançar.`,
        )
      }
    }

    // ── 4) INSERT no razão (UNIQUE payment_id_mp = trava de corrida) ───────
    const paymentIdMp = `manual:${String(input.pedidoId)}:${String(instalamentoAberto)}`
    let pagamentoId: number
    try {
      const [cabecalho] = await db
        .insert(pagamentosPedido)
        .values({
          pedidoId: input.pedidoId,
          instalamento: instalamentoAberto,
          referenciaMes: dateDoMes(mesClave),
          valorCentavos: input.valorCentavos,
          moeda: "BRL",
          paymentIdMp,
          origem: "manual",
          status: "aprovado",
          dataPagamento,
          motivo: input.motivo,
          assetComprovanteId: input.assetComprovanteId ?? null,
          lancadoPor: ator,
        })
      pagamentoId = Number(
        (cabecalho as { insertId?: number } | undefined)?.insertId ?? 0,
      )
    } catch (erro) {
      if (this.erroDuplicado(erro)) {
        throw new ConflictException(
          `O mês ${mesClave} acabou de ser lançado em outra operação (chave ${paymentIdMp} já existe) — nada foi duplicado.`,
        )
      }
      throw erro
    }
    if (!Number.isSafeInteger(pagamentoId) || pagamentoId <= 0) {
      throw new ConflictException(
        `O mês ${mesClave} já está lançado (chave ${paymentIdMp}) — lançamento idempotente recusado.`,
      )
    }

    // ── 5) Estado da assinatura (R3): meses_pagos+1, proxima_cobranca
    //      determinística (sem PSP) e 'inadimplente' → 'ativa' limpando a
    //      inadimplência. `pedidos.status` jamais tocado; UPDATE condicional
    //      à família 'pago' (mesma trava do webhook S4). ────────────────────
    const eraInadimplente = pedido.statusAssinatura === "inadimplente"
    const [resultadoUpdate] = await db
      .update(pedidos)
      .set({
        mesesPagos: Number(pedido.mesesPagos ?? 0) + 1,
        proximaCobranca: somarMeses(dataPagamento, mesesDoCiclo(pedido.ciclo)),
        statusAssinatura: "ativa" as const,
        inadimplenteDesde: null,
      })
      .where(
        and(
          eq(pedidos.id, input.pedidoId),
          inArray(pedidos.status, ["pago", "provisionando", "entregue"]),
        ),
      )
    const afetadas = Number(
      (resultadoUpdate as { affectedRows?: number } | undefined)?.affectedRows ?? 0,
    )

    this.logger.log(
      `Pedido ${String(input.pedidoId)}: lançamento manual (PIX avulso) do ciclo ${String(instalamentoAberto)} ` +
        `(${String(input.valorCentavos)} centavos, competência ${mesClave}) por "${ator}"` +
        (input.assetComprovanteId !== undefined
          ? `, comprovante asset ${String(input.assetComprovanteId)}`
          : "") +
        (eraInadimplente ? " — reativação do console acionada" : ""),
    )

    // Reativação automática (R5/S6) SEM chamar PSP: só quando o estado local
    // partiu de 'inadimplente' e o UPDATE de cobrança pegou a transição.
    // Fire-and-forget (mesma política do webhook): o estado de cobrança já
    // está garantido no DB; o ciclo S6 re-tenta se o console falhar.
    if (eraInadimplente && afetadas === 1) {
      void this.inadimplencia.reativarAposRegularizacao(input.pedidoId)
    }

    return {
      pagamentoId,
      pedidoId: input.pedidoId,
      instalamento: instalamentoAberto,
      referenciaMes: mesClave,
      valorCentavos: input.valorCentavos,
      statusAssinatura: afetadas === 1 ? "ativa" : (eraInadimplente ? "inadimplente" : "ativa"),
      reativacaoAcionada: eraInadimplente && afetadas === 1,
      assetComprovanteId: input.assetComprovanteId ?? null,
      mensagem:
        afetadas === 1
          ? `Ciclo ${String(instalamentoAberto)} lançado como pago (competência ${mesClave}).`
          : `Ciclo ${String(instalamentoAberto)} lançado no razão, mas o pedido saiu da família de cobrança durante a operação — estado de assinatura preservado.`,
    }
  }

  /** ER_DUP_ENTRY em qualquer invólucro do driver (mysql2 → erro com code). */
  private erroDuplicado(erro: unknown): boolean {
    const code = (erro as { code?: unknown } | null)?.code
    return code === "ER_DUP_ENTRY"
  }

  /**
   * Identidade de auditoria do lançamento (R7): nome → username → e-mail →
   * `usuario:<id>` do core (mesma fonte textual do módulo de assets); sem
   * claims de usuário, `usuario:desconhecido`.
   */
  private async identificarUsuario(usuarioId: number | null): Promise<string> {
    if (usuarioId === null || !Number.isSafeInteger(usuarioId) || usuarioId <= 0) {
      return "usuario:desconhecido"
    }
    try {
      const linhas = (await this.coreDb
        .select({
          nome: usuarios.nome,
          username: usuarios.username,
          email: usuarios.email,
        })
        .from(usuarios)
        .where(eq(usuarios.id, usuarioId))
        .limit(1)) as Registro[]
      const u = linhas.at(0)
      if (!u) return `usuario:${String(usuarioId)}`
      const nome = typeof u.nome === "string" ? u.nome.trim() : ""
      return (
        nome ||
        (typeof u.username === "string" && u.username ? u.username : "") ||
        (typeof u.email === "string" && u.email ? u.email : "") ||
        `usuario:${String(usuarioId)}`
      )
    } catch (erro) {
      this.logger.error(
        `Audit trail do lançamento: falha ao resolver usuário ${String(usuarioId)} no core (${erro instanceof Error ? erro.name : "erro"}) — usando id.`,
      )
      return `usuario:${String(usuarioId)}`
    }
  }

  // ==========================================================================
  // Comprovante via módulo de assets (R7)
  // ==========================================================================

  /**
   * Upload do comprovante (multipart, 1 arquivo). Validação canônica no
   * service (o limite do multer é só defesa de memória, padrão do pedido da
   * vitrine): tipo MIME na allowlist de comprovante, tamanho ≤
   * `VITRINE_UPLOAD_MAX_BYTES`. Grava o binário no storage da plataforma sob
   * `asset/<id>/<arquivo>` e a linha na `assets` do projeto — a chave física
   * nunca vem do cliente.
   */
  async criarComprovante(
    arquivo: ArquivoVitrineMultipart | undefined,
    ator: string,
  ): Promise<VitrineComprovanteAsset> {
    if (!arquivo || !arquivo.buffer || arquivo.buffer.length === 0) {
      throw new BadRequestException(
        "Envie o arquivo do comprovante no campo `arquivo` (multipart).",
      )
    }
    const mime = String(arquivo.mimetype ?? "")
    const tipo = MIME_COMPROVANTE[mime]
    if (!tipo) {
      throw new BadRequestException(
        `Tipo de comprovante não suportado (${mime || "sem MIME"}) — envie PNG, JPEG, WebP ou PDF.`,
      )
    }
    const limite = limiteUploadVitrineBytes()
    const byteSize = Number(arquivo.size ?? arquivo.buffer.length)
    if (byteSize > limite || arquivo.buffer.length > limite) {
      throw new BadRequestException(
        `Comprovante excede o limite de upload da vitrine (${String(Math.round(limite / 1024 / 1024))} MB).`,
      )
    }
    const hash = createHash("sha256").update(arquivo.buffer).digest("hex")
    const nomeOriginal = String(arquivo.originalname ?? "").slice(0, 255)

    const db = await this.vitrine.obterDbProjeto()
    const [cabecalho] = await db.insert(assets).values({
      tipo,
      url: "",
      hash,
      tags: null,
      origem: "upload",
      tema: "comprovante de lançamento manual (R7)",
      mimeType: mime,
      nomeOriginal,
      byteSize: arquivo.buffer.length,
    })
    const assetId = Number(
      (cabecalho as { insertId?: number } | undefined)?.insertId ?? 0,
    )
    if (!Number.isSafeInteger(assetId) || assetId <= 0) {
      throw new BadRequestException("Falha ao registrar o comprovante (asset).")
    }

    let chave: string
    try {
      const resultado = await this.storage.gravarAsset(
        assetId,
        this.storage.nomeSeguro(nomeOriginal || "comprovante"),
        Readable.from(arquivo.buffer),
        mime,
      )
      chave = resultado.chave
      await db.update(assets).set({ url: chave }).where(eq(assets.id, assetId))
    } catch (erro) {
      // Row órfã sem binário é pior que falha: tenta remover e responde 400
      // claro (mesma política do upload de documentos do pedido).
      try {
        await db.delete(assets).where(eq(assets.id, assetId))
      } catch {
        /* melhor esforço — a lixeira fica visível na tabela assets p/ limpeza */
      }
      this.logger.error(
        `Armazenamento do comprovante falhou (asset ${String(assetId)}): ${erro instanceof Error ? erro.name : "erro"}`,
      )
      throw new BadRequestException(
        "Falha ao armazenar o comprovante no servidor. Tente novamente.",
      )
    }

    this.logger.log(
      `Comprovante asset ${String(assetId)} gravado (${chave}, ${String(arquivo.buffer.length)} bytes) por "${ator}"`,
    )
    return {
      assetId,
      tipo,
      mime,
      nomeOriginal,
      byteSize: arquivo.buffer.length,
      chave,
    }
  }

  /**
   * Preview do comprovante pelo admin: metadados da `assets` + conteúdo em
   * base64 lido do storage pela chave gravada (a rota exige a trilogia admin;
   * o binário jamais é servido anonimamente). Asset ausente ou sem chave →
   * 404 (nunca 500 enumerável).
   */
  async obterComprovante(assetIdInput: string | number): Promise<VitrineComprovanteConteudo> {
    const assetId = Number(assetIdInput)
    if (!Number.isSafeInteger(assetId) || assetId <= 0) {
      throw new BadRequestException("id de asset inválido")
    }
    const db = await this.vitrine.obterDbProjeto()
    const linhas = (await db
      .select({
        id: assets.id,
        tipo: assets.tipo,
        url: assets.url,
        mimeType: assets.mimeType,
        nomeOriginal: assets.nomeOriginal,
        byteSize: assets.byteSize,
      })
      .from(assets)
      .where(eq(assets.id, assetId))
      .limit(1)) as Registro[]
    const linha = linhas.at(0)
    const chave = typeof linha?.url === "string" ? linha.url : ""
    if (!linha || chave === "") {
      throw new NotFoundException("Comprovante não encontrado.")
    }
    let buffer: Buffer
    try {
      const { stream } = await this.storage.baixar(chave)
      const partes: Buffer[] = []
      for await (const pedaco of stream) {
        partes.push(Buffer.isBuffer(pedaco) ? pedaco : Buffer.from(pedaco as Uint8Array))
      }
      buffer = Buffer.concat(partes)
    } catch (erro) {
      this.logger.error(
        `Leitura do comprovante ${String(assetId)} falhou no storage (${chave}): ${erro instanceof Error ? erro.name : "erro"}`,
      )
      throw new NotFoundException("Comprovante não encontrado.")
    }
    return {
      asset: {
        assetId: Number(linha.id),
        tipo: (linha.tipo as VitrineComprovanteAsset["tipo"]) ?? "outro",
        mime: String(linha.mimeType ?? "application/octet-stream"),
        nomeOriginal: String(linha.nomeOriginal ?? ""),
        byteSize: Number(linha.byteSize ?? buffer.length) || buffer.length,
        chave,
      },
      conteudoBase64: buffer.toString("base64"),
    }
  }
}
