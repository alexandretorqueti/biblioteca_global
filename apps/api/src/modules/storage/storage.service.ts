/**
 * StorageService — fachada do object storage imutável (macro #11,
 * subtarefa 5 — REQ-NF-004) sobre `@biblioteca-global/storage`.
 *
 * Regras de domínio:
 * - Chaves canônicas: `peca/{pecaId}/rev/{N}/{arquivo}` e
 *   `asset/{assetId}/{arquivo}`;
 * - IMUTABILIDADE: put em chave existente é proibido. Gravar a mesma peça
 *   de novo NUNCA sobrescreve — o serviço calcula a próxima `rev` livre
 *   (regenerar ⇒ rev_N+1; a rev anterior permanece download-ável);
 * - limite duro por objeto (default 500 MiB) com contagem em streaming —
 *   memória O(chunk/part), nunca o arquivo inteiro;
 * - driver (s3/minIO ou fallback local) vem só de env — nada de estado no
 *   processo: restart não torna objetos inacessíveis.
 */
import { Injectable } from "@nestjs/common"
import { Readable } from "node:stream"
import {
  criarStorageDriver,
  chaveAsset,
  chavePeca,
  nomeArquivoSeguro,
  prefixoRevsPeca,
  revDaChavePeca,
  type MetaObjeto,
  type StorageDriver,
} from "@biblioteca-global/storage"
import { EnvService } from "../../config/env.service"

export interface ResultadoGravacao {
  chave: string
  rev: number | null
  byteSize: number
  etag: string
  contentType: string
}

/** Tentativas de correção de corrida de `rev` (dois workers, mesma peça). */
const TENTATIVAS_REV = 5

@Injectable()
export class StorageService {
  private driver?: StorageDriver

  constructor(private readonly env: EnvService) {}

  get storage(): StorageDriver {
    if (!this.driver) {
      this.driver = criarStorageDriver(this.configStorage())
    }
    return this.driver
  }

  /** Visível para testes: config vem 100% do EnvService. */
  private configStorage() {
    const driver = this.env.storageDriver
    const maxBytes = this.env.storageMaxBytes
    if (driver === "s3") {
      return {
        driver: "s3" as const,
        maxBytes,
        s3: {
          endpoint: this.env.storageS3Endpoint,
          bucket: this.env.storageS3Bucket,
          region: this.env.storageS3Region,
          accessKeyId: this.env.storageS3AccessKeyId,
          secretAccessKey: this.env.storageS3SecretAccessKey,
          partBytes: this.env.storagePartBytes,
        },
      }
    }
    return {
      driver: "local" as const,
      maxBytes,
      local: { diretorioRaiz: this.env.storageDir },
    }
  }

  /**
   * Grava a arte final de uma peça na próxima rev livre. Nunca sobrescreve:
   * corrida de `rev` (409) avança para a seguinte, sem perder a anterior.
   */
  async gravarPeca(
    pecaId: number,
    arquivo: string,
    fonte: Readable,
    contentType: string,
    byteSizeDeclarado?: number,
  ): Promise<ResultadoGravacao> {
    for (let tentativa = 0; tentativa < TENTATIVAS_REV; tentativa++) {
      const rev = await this.proximaRev(pecaId)
      const chave = chavePeca(pecaId, rev, arquivo)
      try {
        const meta = await this.storage.put(chave, fonte, {
          contentType,
          byteSizeDeclarado,
        })
        return {
          chave: meta.chave,
          rev,
          byteSize: meta.byteSize,
          etag: meta.etag,
          contentType: meta.contentType,
        }
      } catch (erro) {
        // Corrida: outra gravação ocupou esta rev — tenta a próxima (a fonte
        // só é relesível em testes; em produção o cliente reenvia).
        if (
          erro &&
          typeof erro === "object" &&
          (erro as { name?: string }).name === "ObjetoExistenteError" &&
          tentativa + 1 < TENTATIVAS_REV &&
          fonte.readableDidRead === false
        ) {
          continue
        }
        throw erro
      }
    }
    throw new Error(
      `storage: não havia rev livre para a peça ${pecaId} em ${TENTATIVAS_REV} tentativas`,
    )
  }

  /** Grava asset (b-roll, thumb, template) — imutável por chave canônica. */
  async gravarAsset(
    assetId: number,
    arquivo: string,
    fonte: Readable,
    contentType: string,
    byteSizeDeclarado?: number,
  ): Promise<ResultadoGravacao> {
    const chave = chaveAsset(assetId, arquivo)
    const meta = await this.storage.put(chave, fonte, {
      contentType,
      byteSizeDeclarado,
    })
    return {
      chave: meta.chave,
      rev: null,
      byteSize: meta.byteSize,
      etag: meta.etag,
      contentType: meta.contentType,
    }
  }

  /** Próxima rev livre para a peça (1 quando não existe nenhuma). */
  async proximaRev(pecaId: number): Promise<number> {
    const itens = await this.storage.list(prefixoRevsPeca(pecaId))
    let max = 0
    for (const item of itens) {
      const rev = revDaChavePeca(item.chave)
      if (rev !== null && rev > max) max = rev
    }
    return max + 1
  }

  baixar(chave: string): Promise<{ meta: MetaObjeto; stream: Readable }> {
    return this.storage.get(chave)
  }

  estatisticas(chave: string): Promise<MetaObjeto | null> {
    return this.storage.stat(chave)
  }

  listar(prefixo: string, limite?: number): Promise<MetaObjeto[]> {
    return this.storage.list(prefixo, limite)
  }

  /**
   * URL pública de download: presigned V4 quando o driver suporta (s3),
   * senão URL do proxy interno da própria API (fallback local).
   */
  urlDeAcesso(chave: string, segundos?: number): string {
    const ttl = segundos ?? this.env.storagePresignedTtlSegundos
    const assinada = this.storage.urlAssinada?.(chave, ttl)
    if (assinada) return assinada
    return `/api/storage/objeto?chave=${encodeURIComponent(chave)}`
  }

  /** Sanitiza nome vindo do cliente para o formato canônico. */
  nomeSeguro(arquivo: string): string {
    return nomeArquivoSeguro(arquivo)
  }
}
