/**
 * StorageController — face HTTP do object storage (macro #11, subtarefa 5).
 *
 * Rotas (todas sob `/api/storage`, já cobertas pelo rate-limit base da
 * infra — RATE_LIMIT_INFRA_PATHS):
 * - POST `peca/:pecaId?arquivo=nome.mp4` — upload em streaming do corpo
 *   bruto; grava na próxima rev livre (nunca sobrescreve);
 * - POST `asset/:assetId?arquivo=nome.png` — idem para assets;
 * - GET  `lista?prefixo=`, GET `stat?chave=` — metadados;
 * - GET  `objeto?chave=` — download via proxy interno (fallback local);
 * - GET  `url?chave=&exp=` — URL de acesso (presigned no S3/minIO).
 *
 * Mapa de erros de domínio: chave inválida → 400; objeto ausente → 404;
 * sobrescrita → 409; acima de 500 MiB → 413 (sem nunca ler o restante).
 * O streaming usa o Request cru do Express (body-parser não consome
 * content-types binários) — memória O(chunk), nunca arquivo em RAM.
 */
import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common"
import type { Request, Response } from "express"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import {
  ChaveInvalidaError,
  LimiteTamanhoExcedidoError,
  ObjetoExistenteError,
  ObjetoNaoEncontradoError,
  validarChave,
} from "@biblioteca-global/storage"
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../common/guards/project-scope.guard"
import { RolesGuard } from "../../common/guards/roles.guard"
import { Roles } from "../../common/decorators/roles.decorator"
import { StorageService } from "./storage.service"

const GUARDS = [JwtAuthGuard, ProjectScopeGuard, RolesGuard] as const

function paraHttp(erro: unknown): HttpException {
  if (erro instanceof ChaveInvalidaError) return new BadRequestException(erro.message)
  if (erro instanceof ObjetoNaoEncontradoError) {
    return new HttpException(erro.message, HttpStatus.NOT_FOUND)
  }
  if (erro instanceof ObjetoExistenteError) return new ConflictException(erro.message)
  if (erro instanceof LimiteTamanhoExcedidoError) {
    return new HttpException(erro.message, HttpStatus.PAYLOAD_TOO_LARGE)
  }
  if (erro instanceof HttpException) return erro
  throw erro
}

function idPositivo(bruto: string, nome: string): number {
  const n = Number(bruto)
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new BadRequestException(`${nome} deve ser um inteiro positivo`)
  }
  return n
}

@Controller("storage")
@UseGuards(...GUARDS)
export class StorageController {
  constructor(private readonly service: StorageService) {}

  /** Upload streaming da arte de uma peça → rev_N+1 imutável. */
  @Post("peca/:pecaId")
  @Roles("admin")
  async gravarPeca(
    @Param("pecaId") pecaIdBruta: string,
    @Query("arquivo") arquivo: string | undefined,
    @Req() request: Request,
  ) {
    const pecaId = idPositivo(pecaIdBruta, "pecaId")
    const nome = this.service.nomeSeguro(arquivo ?? "artefato")
    const { fonte, declarado, contentType } = corpoBinario(request)
    try {
      return await this.service.gravarPeca(pecaId, nome, fonte, contentType, declarado)
    } catch (erro) {
      fonte.destroy()
      throw paraHttp(erro)
    }
  }

  /** Upload streaming de asset (b-roll, thumb, template) → chave canônica. */
  @Post("asset/:assetId")
  @Roles("admin")
  async gravarAsset(
    @Param("assetId") assetIdBruto: string,
    @Query("arquivo") arquivo: string | undefined,
    @Req() request: Request,
  ) {
    const assetId = idPositivo(assetIdBruto, "assetId")
    const nome = this.service.nomeSeguro(arquivo ?? "asset")
    const { fonte, declarado, contentType } = corpoBinario(request)
    try {
      return await this.service.gravarAsset(assetId, nome, fonte, contentType, declarado)
    } catch (erro) {
      fonte.destroy()
      throw paraHttp(erro)
    }
  }

  /** Lista metadados por prefixo (ex.: `peca/42/rev/` → todas as revisões). */
  @Get("lista")
  async listar(@Query("prefixo") prefixo = "", @Query("limite") limite?: string) {
    try {
      const n = limite !== undefined ? Number(limite) : undefined
      if (n !== undefined && (!Number.isSafeInteger(n) || n <= 0 || n > 10_000)) {
        throw new BadRequestException("limite deve ser um inteiro entre 1 e 10000")
      }
      return await this.service.listar(prefixo, n)
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  /** Metadados de uma chave (HEAD-equivalente). */
  @Get("stat")
  async stat(@Query("chave") chave: string) {
    try {
      const meta = await this.service.estatisticas(validarChave(chave ?? ""))
      if (!meta) {
        throw new HttpException("objeto não encontrado", HttpStatus.NOT_FOUND)
      }
      return meta
    } catch (erro) {
      throw paraHttp(erro)
    }
  }

  /** Download por proxy interno (fallback do presigned). */
  @Get("objeto")
  async objeto(@Query("chave") chave: string, @Res() response: Response) {
    try {
      const { meta, stream } = await this.service.baixar(validarChave(chave ?? ""))
      response.status(200)
      response.setHeader("content-type", meta.contentType)
      response.setHeader("content-length", String(meta.byteSize))
      response.setHeader("etag", `"${meta.etag}"`)
      response.setHeader("cache-control", "private, max-age=31536000, immutable")
      await pipeline(stream, response)
    } catch (erro) {
      if (!response.headersSent) {
        response.status(404).json({ message: "objeto não encontrado" })
        return
      }
      response.destroy()
    }
  }

  /** URL de acesso: presigned V4 no minIO/S3, proxy interno no local. */
  @Get("url")
  async url(@Query("chave") chave: string, @Query("exp") exp?: string) {
    try {
      validarChave(chave ?? "")
    } catch (erro) {
      throw paraHttp(erro)
    }
    const segundos = exp !== undefined ? Number(exp) : undefined
    if (segundos !== undefined && (!Number.isFinite(segundos) || segundos < 1 || segundos > 604800)) {
      throw new BadRequestException("exp deve ser um número entre 1 e 604800 segundos")
    }
    const meta = await this.service.estatisticas(chave as string)
    if (!meta) throw new HttpException("objeto não encontrado", HttpStatus.NOT_FOUND)
    return { url: this.service.urlDeAcesso(chave as string, segundos), meta }
  }
}

/**
 * Corpo binário cru como Readable — o body parser global (json/urlencoded/
 * text) não consoma content-types de vídeo/imagem, então o stream da
 * requisição chega intacto aqui. `content-length` vira `byteSizeDeclarado`
 * (rejeição 413 antecipada antes de qualquer byte).
 */
function corpoBinario(request: Request): {
  fonte: Readable
  declarado?: number
  contentType: string
} {
  const contentType =
    (request.headers["content-type"] as string | undefined) ??
    "application/octet-stream"
  const cl = Number(request.headers["content-length"])
  const declarado = Number.isFinite(cl) && cl >= 0 ? cl : undefined
  const fonte = Readable.from(request)
  return { fonte, declarado, contentType }
}
