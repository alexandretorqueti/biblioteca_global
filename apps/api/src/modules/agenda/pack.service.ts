/**
 * PackService — ManualPack determinístico (macro #11, "Agenda editorial",
 * subtarefa 2; UC-04/REQ-F-023).
 *
 * Fecha o caminho v1 da publicação manual: a publicação AGENDADA da peça
 * aprovada vira um ZIP imutável com o vídeo/artefato, a thumbnail e um
 * `post.md` gerado por template determinístico (título, descrição, tags e
 * link UTM — nada de edição manual). Sem upload automático (t13): o Admin
 * baixa o pack, sobe no canal e cola a URL (marcar-como-publicado).
 *
 * Regras duras (função, não confiança):
 *  - a linha lida é a DA PEÇA APROVADA: a `rev` da publicação precisa ser a
 *    rev corrente da linhagem (mesmo `briefId`, maior `rev` entre
 *    `aprovada|agendada|publicando|publicada`); rev diferente → 409 com
 *    motivo, NUNCA gera pack de rev velha;
 *  - artefatos vêm do StorageService: primeiro as chaves canônicas gravadas
 *    na peça (`artefinalUrl`/`thumbnailUrl`), senão a varredura do prefixo
 *    `peca/{pecaId}/rev/{N}/` (arquivo final + thumbnail);
 *  - o ZIP usa writer próprio (`zip.ts`, `node:zlib`) e nomes
 *    `nomeArquivoSeguro`; o pack é gravado em chave derivada imutável
 *    `manualpack/{pecaId}/rev/{N}/pack.zip` — sobrescrita é proibida pelo
 *    storage: pack diferente da mesma rev ganha sufixo `pack-2.zip`…, o
 *    arquivo antigo permanece download-ável;
 *  - `post.md` bate 1:1 com os metadados da aprovada (`titulo`,
 *    `descricao`, `tags`, `utm`/`publicacoes.shortlink`).
 *
 * Sem mudança de schema e sem dependência nova; notificação in-app, worker
 * de publicação e OAuth YouTube pertencem a outras subtarefas da macro.
 */
import { createHash } from "node:crypto"
import { Injectable, Inject } from "@nestjs/common"
import { Readable } from "node:stream"
import { basename } from "node:path"
import { nomeArquivoSeguro, validarChave } from "@biblioteca-global/storage"
import type { MetaObjeto } from "@biblioteca-global/storage"

import { StorageService } from "../storage/storage.service"
import {
  AGENDA_REPOSITORIO_RESOLVEDOR,
  STATUS_APROVADAS_LINHAGEM,
  type PecaPack,
  type PublicacaoPack,
  type RepositorioAgenda,
  type ResolvedorDeRepositorioAgenda,
} from "./agenda.repositorio"
import {
  ErroAgendaNaoEncontrado,
  ErroAgendaRecusada,
} from "./agenda.service"
import { criarZip, type EntradaZipEscrita } from "./zip"

// ============================================================================
// Chaves derivadas do pack (imutáveis por geração)
// ============================================================================

/** Prefixo de todos os packs de uma peça: `manualpack/{pecaId}/rev/`. */
export function prefixoManualpackPeca(pecaId: number): string {
  return `manualpack/${String(pecaId)}/rev/`
}

/** Chave do pack da geração N (1 = `pack.zip`, sem sobrescrever nunca). */
export function chaveManualpack(pecaId: number, rev: number, geracao: number): string {
  const nome = geracao <= 1 ? "pack.zip" : `pack-${String(geracao)}.zip`
  return validarChave(`manualpack/${String(pecaId)}/rev/${String(rev)}/${nome}`)
}

/** Geração codada em `pack.zip` (1) / `pack-{n}.zip` (n); nada → null. */
export function geracaoDaChaveManualpack(chave: string): number | null {
  const m = /^manualpack\/\d+\/rev\/\d+\/pack(?:-(\d+))?\.zip$/.exec(chave)
  if (!m) return null
  const n = m[1] === undefined ? 1 : Number(m[1])
  return Number.isSafeInteger(n) && n >= 1 ? n : null
}

/** Candidateia de chaves livres: `pack.zip` → `pack-2.zip` → … → `pack-21.zip`. */
export const GERACOES_MANUALPACK_MAX = 21

// ============================================================================
// post.md — template determinístico (UC-04: título, descrição, tags, UTM)
// ============================================================================

export interface ConteudoPostMd {
  titulo: string
  descricao: string
  tags: string[]
  linkUtm: string
}

/**
 * `post.md` SEMPRE igual para os mesmos metadados: cabeçalho com o título,
 * descrição, lista de tags e o link UTM da publicação. Sem timestamps, sem
 * aleatoriedade — bytes determinísticos.
 */
export function gerarPostMd(conteudo: ConteudoPostMd): string {
  return [
    `# ${conteudo.titulo}`,
    "",
    conteudo.descricao,
    "",
    `Tags: ${conteudo.tags.join(", ")}`,
    "",
    `Link UTM: ${conteudo.linkUtm}`,
    "",
  ].join("\n")
}

/** Extração tolerante de `pecas.metadados` → conteúdo do post.md. */
export function metadadosParaPostMd(
  metadados: Record<string, unknown> | null,
  shortlinkPublicacao: string | null,
): ConteudoPostMd {
  const meta = metadados ?? {}
  const texto = (v: unknown): string => (typeof v === "string" ? v : "")
  const utm = (meta.utm ?? null) as { shortlink?: unknown } | null
  const brutoTags = meta.tags
  const tags = Array.isArray(brutoTags)
    ? brutoTags.map((t) => (typeof t === "string" ? t : String(t ?? ""))).filter((t) => t !== "")
    : typeof brutoTags === "string"
      ? brutoTags
          .split(",")
          .map((t) => t.trim())
          .filter((t) => t !== "")
      : []
  const link =
    texto(shortlinkPublicacao).trim() || texto(utm?.shortlink).trim()
  return {
    titulo: texto(meta.titulo),
    descricao: texto(meta.descricao),
    tags,
    linkUtm: link,
  }
}

// ============================================================================
// Resultados
// ============================================================================

export interface ArtefatosPack {
  /** Chave do vídeo/artefato final lido do storage. */
  artefatoChave: string
  /** Chave da thumbnail lida do storage. */
  thumbnailChave: string
}

export interface ResultadoPack {
  publicacaoId: number
  pecaId: number
  rev: number
  canalId: number
  /** Chave imutável do pack gravado nesta geração. */
  chave: string
  /** `false` = pack idêntico já existia (validado por tamanho + etag). */
  novo: boolean
  /** URL de acesso do storage (presigned S3 ou proxy local da API). */
  url: string
  /** Rota autenticada de download deste módulo. */
  downloadUrl: string
  /** Nome sugerido do arquivo (content-disposition). */
  nomeArquivo: string
  postMd: string
  conteudo: ConteudoPostMd
  artefatos: ArtefatosPack
  entradas: EntradaZipEscrita[]
  bytesZip: number
  shortlink: string
}

export interface ResultadoDownloadPack {
  chave: string
  meta: MetaObjeto
  stream: Readable
  nomeArquivo: string
}

// ============================================================================
// Artefatos: classificação da varredura `peca/{id}/rev/{N}/`
// ============================================================================

const EXT_ARTEFATO = [".mp4", ".mkv", ".webm", ".mov", ".png", ".jpg", ".jpeg", ".webp", ".gif"]
const EXT_IMAGEM = [".png", ".jpg", ".jpeg", ".webp", ".gif"]
const ARQUIVO_POST_MD = "post.md"

function extensaoDe(nome: string): string {
  const i = nome.lastIndexOf(".")
  return i === -1 ? "" : nome.slice(i).toLowerCase()
}

function ehThumbnail(nome: string): boolean {
  return /thumb/i.test(nome)
}

/** Chave candidata só passa se for sintaticamente válida no storage. */
function chaveUtilizavel(chave: string | null): chave is string {
  if (!chave || !chave.trim()) return false
  try {
    validarChave(chave)
    return true
  } catch {
    return false
  }
}

// ============================================================================
// Serviço
// ============================================================================

@Injectable()
export class PackService {
  constructor(
    private readonly storage: StorageService,
    @Inject(AGENDA_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioAgenda,
  ) {}

  /**
   * POST /api/agenda/manualpack/:publicacaoId — valida a rev aprovada da
   * linhagem, monta `post.md` + ZIP e grava em chave derivada imutável.
   * Pack idêntico já gravado é REAPROVEITADO (validação); pack diferente da
   * mesma rev cria sufixo — o anterior nunca é sobrescrito.
   */
  async gerarPack(args: {
    projetoId: number
    publicacaoId: number
  }): Promise<ResultadoPack> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const publicacao = await repo.obterPublicacaoPack(args.publicacaoId)
    if (!publicacao) {
      throw new ErroAgendaNaoEncontrado(
        `publicação ${String(args.publicacaoId)} não existe no escopo deste projeto`,
      )
    }
    if (publicacao.status === "cancelada") {
      throw new ErroAgendaRecusada(
        "publicacao_nao_embalavel",
        `a publicação ${String(publicacao.id)} está cancelada — ManualPack só existe para publicações do fluxo de publicação (§10)`,
        { publicacaoId: publicacao.id, status: publicacao.status },
      )
    }
    const peca = await repo.obterPecaPack(publicacao.pecaId)
    if (!peca) {
      throw new ErroAgendaNaoEncontrado(
        `peça ${String(publicacao.pecaId)} da publicação ${String(publicacao.id)} não existe neste projeto`,
      )
    }
    await this.validarRevAprovada(repo, publicacao, peca)

    const artefatos = await this.resolverArtefatos(peca)
    const conteudo = metadadosParaPostMd(peca.metadados, publicacao.shortlink)
    const postMd = gerarPostMd(conteudo)

    const [bytesArtefato, bytesThumbnail] = await Promise.all([
      this.baixarBytes(artefatos.artefatoChave),
      this.baixarBytes(artefatos.thumbnailChave),
    ])

    const entradas = [
      { nome: this.nomeDeEntrada(artefatos.artefatoChave, "artefato", []), dados: bytesArtefato },
      {
        nome: this.nomeDeEntrada(artefatos.thumbnailChave, "thumbnail", [
          this.nomeDeEntrada(artefatos.artefatoChave, "artefato", []),
        ]),
        dados: bytesThumbnail,
      },
      { nome: ARQUIVO_POST_MD, dados: Buffer.from(postMd, "utf8") },
    ]
    const zip = criarZip(entradas)
    const gravado = await this.gravarPack(zip.bytes, peca.id, peca.rev)

    const shortCode = publicacao.shortCode ?? `p${String(peca.id)}`
    return {
      publicacaoId: publicacao.id,
      pecaId: peca.id,
      rev: peca.rev,
      canalId: publicacao.canalId,
      chave: gravado.chave,
      novo: gravado.novo,
      url: this.storage.urlDeAcesso(gravado.chave),
      downloadUrl: `/api/agenda/manualpack/${String(publicacao.id)}/download`,
      nomeArquivo: nomeArquivoSeguro(`manualpack-${shortCode}-rev${String(peca.rev)}.zip`),
      postMd,
      conteudo,
      artefatos,
      entradas: zip.entradas,
      bytesZip: zip.bytes.length,
      shortlink: conteudo.linkUtm,
    }
  }

  /**
   * GET /api/agenda/manualpack/:publicacaoId/download — serve exatamente o
   * pack MAIS RECENTE da rev desta publicação (sem regerar). Pack nunca
   * gerado ou publicação/peça ausente → 404.
   */
  async resolverDownload(args: {
    projetoId: number
    publicacaoId: number
  }): Promise<ResultadoDownloadPack> {
    const repo = await this.resolvedor.paraProjeto(args.projetoId)
    const publicacao = await repo.obterPublicacaoPack(args.publicacaoId)
    if (!publicacao) {
      throw new ErroAgendaNaoEncontrado(
        `publicação ${String(args.publicacaoId)} não existe no escopo deste projeto`,
      )
    }
    const peca = await repo.obterPecaPack(publicacao.pecaId)
    if (!peca) {
      throw new ErroAgendaNaoEncontrado(
        `peça ${String(publicacao.pecaId)} da publicação ${String(publicacao.id)} não existe neste projeto`,
      )
    }
    const chave = await this.achaveUltimoPack(peca.id, peca.rev)
    const { meta, stream } = await this.storage.baixar(chave)
    const shortCode = publicacao.shortCode ?? `p${String(peca.id)}`
    return {
      chave,
      meta,
      stream,
      nomeArquivo: nomeArquivoSeguro(`manualpack-${shortCode}-rev${String(peca.rev)}.zip`),
    }
  }

  // ----------------------------------------------------------------------------

  /**
   * Barreira de rev (critério UC-04): a publicação só é embalada se a SUA
   * peça for a linha aprovada CORRENTE da linhagem — estado aprovado-ou-
   * posterior E maior rev nesse conjunto (via `briefId`/`pecaOrigemId`).
   */
  private async validarRevAprovada(
    repo: RepositorioAgenda,
    publicacao: PublicacaoPack,
    peca: PecaPack,
  ): Promise<void> {
    const aprovada = (STATUS_APROVADAS_LINHAGEM as readonly string[]).includes(peca.status)
    const revCorrente = await repo.revAprovadaCorrenteDaLinhagem(peca.briefId)
    if (!aprovada) {
      throw new ErroAgendaRecusada(
        "rev_diferente_aprovada",
        `ManualPack só gera para a peça aprovada — a peça ${String(peca.id)} (rev ${String(
          peca.rev,
        )}) está em "${peca.status}"`,
        { publicacaoId: publicacao.id, pecaId: peca.id, rev: peca.rev, status: peca.status },
      )
    }
    if (revCorrente === null || revCorrente !== peca.rev) {
      throw new ErroAgendaRecusada(
        "rev_diferente_aprovada",
        `a publicação ${String(publicacao.id)} aponta para a rev ${String(peca.rev)} da linhagem, ` +
          `mas a rev aprovada corrente do brief ${String(peca.briefId)} é ${String(
            revCorrente ?? "nenhuma",
          )} — rev antiga não é embalada (gere a pack da rev vigente)`,
        {
          publicacaoId: publicacao.id,
          pecaId: peca.id,
          rev: peca.rev,
          revAprovadaCorrente: revCorrente,
        },
      )
    }
  }

  /**
   * Chaves dos artefatos: as gravadas na peça (canônicas de trabalho) têm
   * precedência; ausentes/inexistentes, varre `peca/{id}/rev/{N}/` e
   * classifica (final + thumbnail) em ordem determinística.
   */
  private async resolverArtefatos(peca: PecaPack): Promise<ArtefatosPack> {
    let artefatoChave: string | null = null
    let thumbnailChave: string | null = null

    if (chaveUtilizavel(peca.artefinalUrl) && (await this.storage.estatisticas(peca.artefinalUrl))) {
      artefatoChave = peca.artefinalUrl
    }
    if (
      chaveUtilizavel(peca.thumbnailUrl) &&
      (await this.storage.estatisticas(peca.thumbnailUrl))
    ) {
      thumbnailChave = peca.thumbnailUrl
    }

    if (!artefatoChave || !thumbnailChave) {
      const prefixo = `peca/${String(peca.id)}/rev/${String(peca.rev)}/`
      const objetos = (await this.storage.listar(prefixo)).filter(
        (o) => o.chave.startsWith(prefixo),
      )
      const chaves = objetos.map((o) => o.chave).sort()
      if (!artefatoChave) {
        artefatoChave =
          chaves.find((c) => {
            const nome = basename(c)
            return !ehThumbnail(nome) && EXT_ARTEFATO.includes(extensaoDe(nome))
          }) ?? null
      }
      if (!thumbnailChave) {
        thumbnailChave =
          chaves.find((c) => {
            const nome = basename(c)
            return ehThumbnail(nome) && EXT_IMAGEM.includes(extensaoDe(nome))
          }) ?? null
      }
    }

    const faltando: string[] = []
    if (!artefatoChave) faltando.push("artefato final (vídeo/arte)")
    if (!thumbnailChave) faltando.push("thumbnail")
    if (faltando.length > 0) {
      throw new ErroAgendaRecusada(
        "artefato_ausente",
        `ManualPack da peça ${String(peca.id)} (rev ${String(peca.rev)}) não tem ${faltando.join(
          " e ",
        )} no storage — a peça precisa de artefato verificado antes do pacote (checklist §7/§11)`,
        { pecaId: peca.id, rev: peca.rev, faltando },
      )
    }
    return { artefatoChave: artefatoChave as string, thumbnailChave: thumbnailChave as string }
  }

  /** Nome da entrada no ZIP: basename seguro da chave, sem colidir. */
  private nomeDeEntrada(chave: string, rotulo: string, ocupados: string[]): string {
    let nome = nomeArquivoSeguro(basename(chave))
    if (nome === ARQUIVO_POST_MD || ocupados.includes(nome)) {
      const ext = extensaoDe(nome)
      const base = ext ? nome.slice(0, -ext.length) : nome
      nome = nomeArquivoSeguro(`${rotulo}-${base}${ext}`)
    }
    return nome
  }

  private async baixarBytes(chave: string): Promise<Buffer> {
    const { stream } = await this.storage.baixar(chave)
    const pedacos: Buffer[] = []
    for await (const pedaco of stream) {
      pedacos.push(Buffer.isBuffer(pedaco) ? pedaco : Buffer.from(pedaco as Uint8Array))
    }
    return Buffer.concat(pedacos)
  }

  /**
   * Gravação imutável com candidateia de gerações: chave livre → grava;
   * conteúdo idêntico (tamanho + etag sha256) → reutiliza; conteúdo
   * diferente em `pack.zip` → `pack-2.zip`… Nunca sobrescreve (o storage
   * também não permite).
   */
  private async gravarPack(
    bytes: Buffer,
    pecaId: number,
    rev: number,
  ): Promise<{ chave: string; novo: boolean }> {
    const sha = createHash("sha256").update(bytes).digest("hex")
    for (let geracao = 1; geracao <= GERACOES_MANUALPACK_MAX; geracao++) {
      const chave = chaveManualpack(pecaId, rev, geracao)
      const existente = await this.storage.estatisticas(chave)
      if (existente) {
        if (existente.byteSize === bytes.length && existente.etag === sha) {
          return { chave, novo: false }
        }
        continue
      }
      try {
        await this.storage.storage.put(chave, Readable.from([bytes]), {
          contentType: "application/zip",
          byteSizeDeclarado: bytes.length,
        })
        return { chave, novo: true }
      } catch (erro) {
        // Corrida (outro processo gravou esta geração): segue para a próxima.
        if ((erro as { name?: string })?.name === "ObjetoExistenteError") continue
        throw erro
      }
    }
    throw new ErroAgendaRecusada(
      "manualpack_esgotado",
      `não há chave de ManualPack livre para a peça ${String(pecaId)} rev ${String(rev)} — ` +
        `as ${String(GERACOES_MANUALPACK_MAX)} gerações de pack desta rev já existem`,
      { pecaId, rev },
    )
  }

  /** Chave do pack de maior geração gravada para a rev (404 se nenhuma). */
  private async achaveUltimoPack(pecaId: number, rev: number): Promise<string> {
    const prefixo = prefixoManualpackPeca(pecaId)
    const objetos = await this.storage.listar(prefixo)
    let melhor: { chave: string; geracao: number } | null = null
    const revPrefixo = `${prefixo}${String(rev)}/`
    for (const objeto of objetos) {
      if (!objeto.chave.startsWith(revPrefixo)) continue
      const geracao = geracaoDaChaveManualpack(objeto.chave)
      if (geracao === null) continue
      if (!melhor || geracao > melhor.geracao) melhor = { chave: objeto.chave, geracao }
    }
    if (!melhor) {
      throw new ErroAgendaNaoEncontrado(
        `nenhum ManualPack gerado para a peça ${String(pecaId)} (rev ${String(rev)}) — ` +
          "chame POST /api/agenda/manualpack/:publicacaoId antes de baixar",
      )
    }
    return melhor.chave
  }
}
