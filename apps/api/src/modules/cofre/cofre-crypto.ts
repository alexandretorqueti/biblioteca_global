/**
 * Camada de cifra do cofre (macro #11, subtarefa 4 — REQ-NF-005).
 *
 * Reutiliza `common/crypto/generic.ts` (AES-256-GCM, serialização
 * `iv:tag:ciphertext` em base64) com chave DEDICADA em env:
 * `COFRE_ENCRYPTION_KEY` (32 bytes hex; nunca no repositório). A chave é lida
 * POR CHAMADA (padrão `CredenciaisCipherService`), então rotação via env +
 * restart tem efeito imediato.
 *
 * Rotação de chave "sem perda": durante a janela da troca, a env opcional
 * `COFRE_ENCRYPTION_KEY_ANTERIOR` mantém a cifra antiga legível. Uma leitura
 * autenticada pela chave anterior retorna `requerReencrypt: true` e o
 * service re-cifra com a chave nova (coluna `versao` incrementa) — o reencrypt
 * é a materialização do "rotação via coluna versao + reencrypt" da spec.
 *
 * Vazamento zero: o plaintext devolvido e todo material de chave são
 * registrados na redação global (`common/logs`) — se qualquer outro código
 * logar esses strings, sai `[REDACTED]`. Erros NUNCA carregam material:
 * falhas de cifra viram `SegredoCorrompidoError`/`ChaveCofreConfigError`
 * com mensagens estáticas.
 */
import { Injectable, Inject } from "@nestjs/common"
import { decryptValue, encryptValue } from "../../common/crypto/generic"
import { registrarSegredoConhecido } from "../../common/logs/redacao"
import { EnvService } from "../../config/env.service"
import { ChaveCofreConfigError, SegredoCorrompidoError } from "./cofre-tipos"

const KEY_ENV = "COFRE_ENCRYPTION_KEY"
const KEY_ANTERIOR_ENV = "COFRE_ENCRYPTION_KEY_ANTERIOR"

/** Padrão estrito da spec: 64 hex = 32 bytes (genérico aceita base64; cofre non-repo, exige hex). */
const HEX_32 = /^[0-9a-f]{64}$/i

export interface ResultadoDecifrado {
  /** Plaintext — uso EXCLUSIVO server-side; nunca em rota/log/erro. */
  valor: string
  /** true quando a cifra foi autenticada pela chave anterior (reencrypt pendente). */
  requerReencrypt: boolean
}

function ehHex32(valor: string): boolean {
  return HEX_32.test(valor.trim())
}

@Injectable()
export class CofreCrypto {
  // @Inject explícito: funciona sem emitDecoratorMetadata (tsx/esbuild).
  constructor(@Inject(EnvService) private readonly env: EnvService) {}

  /** Cifra com a chave atual. Registra o plaintext na redação (defesa em profundidade). */
  criptografar(valor: string): string {
    const chave = this.chaveAtual()
    registrarSegredoConhecido(valor)
    try {
      return encryptValue(valor, { keyHexOrBase64: chave, keyEnvName: KEY_ENV })
    } catch (erro) {
      throw this.semMaterial(erro)
    }
  }

  /**
   * Decifra com a chave atual; em falha tenta a anterior (janela de rotação).
   * Nunca deixa escapar mensagem do Node (ex.: "unable to authenticate").
   */
  descriptografar(criptografia: string): ResultadoDecifrado {
    const chave = this.chaveAtual()
    const tentativaAtual = this.tentar(criptografia, chave)
    if (tentativaAtual !== undefined) {
      registrarSegredoConhecido(tentativaAtual)
      return { valor: tentativaAtual, requerReencrypt: false }
    }

    const anterior = this.chaveAnterior()
    if (anterior) {
      const valorAntigo = this.tentar(criptografia, anterior, KEY_ANTERIOR_ENV)
      if (valorAntigo !== undefined) {
        registrarSegredoConhecido(valorAntigo)
        return { valor: valorAntigo, requerReencrypt: true }
      }
    }

    throw new SegredoCorrompidoError()
  }

  /** Clona uma cifra existente para a chave atual (reencrypt mantém o mesmo plaintext). */
  recriptografar(criptografia: string): { valorEncrypted: string; alterado: boolean } {
    const { valor, requerReencrypt } = this.descriptografar(criptografia)
    if (!requerReencrypt) return { valorEncrypted: criptografia, alterado: false }
    return { valorEncrypted: this.criptografar(valor), alterado: true }
  }

  private tentar(
    criptografia: string,
    chave: string,
    rotuloEnv: string = KEY_ENV,
  ): string | undefined {
    try {
      return decryptValue(criptografia, { keyHexOrBase64: chave, keyEnvName: rotuloEnv })
    } catch {
      // Falha de formato, tag inválida, chave errada — indistinguível por
      // design (não revela qual chave nem o conteúdo; vira SegredoCorrompido).
      return undefined
    }
  }

  private chaveAtual(): string {
    let bruta: string
    try {
      bruta = this.env.cofreEncryptionKey
    } catch {
      throw new ChaveCofreConfigError()
    }
    if (!ehHex32(bruta)) throw new ChaveCofreConfigError()
    registrarSegredoConhecido(bruta)
    registrarSegredoConhecido(bruta.toLowerCase())
    return bruta.trim()
  }

  private chaveAnterior(): string | undefined {
    const bruta = (this.env.cofreEncryptionKeyAnterior ?? "").trim()
    if (!bruta) return undefined
    if (!ehHex32(bruta)) throw new ChaveCofreConfigError()
    registrarSegredoConhecido(bruta)
    registrarSegredoConhecido(bruta.toLowerCase())
    return bruta
  }

  /** Normaliza qualquer erro do genérico para mensagem estática sem material. */
  private semMaterial(erro: unknown): Error {
    if (
      erro instanceof ChaveCofreConfigError ||
      erro instanceof SegredoCorrompidoError
    ) {
      return erro
    }
    const mensagem = erro instanceof Error ? erro.message : ""
    if (mensagem.includes(KEY_ENV) || mensagem.includes(KEY_ANTERIOR_ENV))
      return new ChaveCofreConfigError()
    return new SegredoCorrompidoError()
  }
}
