/**
 * Cifra write-only das credenciais de integrações externas (macro #10,
 * posição 9/11 — subtarefa 1; REQ-F-024, REQ-NF-002).
 *
 * Reaproveita `common/crypto/generic.ts` (AES-256-GCM, formato
 * `iv:tag:ciphertext` em base64 — mesmo do CPF e das credenciais de banco)
 * acrescentando uma MARCA reconhecível (`enc:v1:`) antes do blob. A marca
 * cumpre dois papéis:
 * - idempotência da gravação: valor já cifrado pela MESMA chave (marca +
 *   formato válido + decryptável) passa por `cifrarSeNecessario` sem
 *   dupla-cifra;
 * - versionamento: `v1` permite migrar algoritmo/formato no futuro sem
 *   ambiguidade com texto legado.
 *
 * Segurança (REQ-NF-002):
 * - a chave vem de `VITRINE_INTEGRACOES_ENCRYPTION_KEY` via EnvService,
 *   lida POR CHAMADA (RF-22 — sem default no TypeScript; rotação de chave
 *   sem redeploy do código); `required()` nomeia a variável ausente;
 * - nenhuma mensagem deste serviço inclui material sensível (valor claro,
 *   ciphertext ou chave) — falha limpa nomeando o problema;
 * - `decifrar` de valor com chave errada/corrompido falha com erro próprio
 *   (o original do GCM vai apenas em `cause`, nunca em mensagem de negócio).
 */
import { Injectable } from "@nestjs/common"
import { decryptValue, encryptValue, type EncryptionContext } from "../../common/crypto/generic"
import { EnvService } from "../../config/env.service"

/** Nome da variável de ambiente da chave (64 hex ou base64 de 32 bytes). */
export const VITRINE_INTEGRACOES_ENCRYPTION_KEY_ENV = "VITRINE_INTEGRACOES_ENCRYPTION_KEY"

/** Marca de formato do ciphertext produzido por este serviço. */
export const MARCA_CIPHER_V1 = "enc:v1:"

/** Mensagem de falha limpa — nunca contém o valor nem a chave. */
const CREDENCIAL_INVALIDA = "Credencial inválida: formato desconhecido ou cifrada com outra chave"

const BASE64_SEGMENTO = /^[A-Za-z0-9+/]+={0,2}$/

@Injectable()
export class CredenciaisCipherService {
  constructor(private readonly env: EnvService) {}

  /** Contexto de cifra com a chave atual do ambiente (leitura por chamada). */
  private contexto(): EncryptionContext {
    return {
      keyHexOrBase64: this.env.vitrineIntegracoesEncryptionKey,
      keyEnvName: VITRINE_INTEGRACOES_ENCRYPTION_KEY_ENV,
    }
  }

  /**
   * O texto tem o FORMATO de ciphertext deste serviço (marca + 3 segmentos
   * base64 não vazios)? Não prova que foi cifrado com a chave atual — a
   * prova é o decrypt em `cifrarSeNecessario`.
   */
  pareceCifrado(valor: string): boolean {
    if (!valor.startsWith(MARCA_CIPHER_V1)) return false
    const partes = valor.slice(MARCA_CIPHER_V1.length).split(":")
    return partes.length === 3 && partes.every((p) => p.length > 0 && BASE64_SEGMENTO.test(p))
  }

  /** Cifra sempre (IV novo por chamada) e retorna `enc:v1:iv:tag:ciphertext`.
   * Valor vazio não é cifrável (o formato não-carrega ciphertext vazio —
   * `generic.ts` exige ciphertext não-vazio para decifrar): limpar a coluna
   * é gravar `null`, cifra de claro vazio falha com erro claro. */
  cifrar(valor: string): string {
    if (valor === "") {
      throw new Error("Nada a cifrar: credencial vazia — use null para limpar a coluna")
    }
    return MARCA_CIPHER_V1 + encryptValue(valor, this.contexto())
  }

  /**
   * Descriptografa um valor produzido por `cifrar`. Formato inválido, chave
   * diferente ou blob corrompido → erro limpo sem material.
   */
  decifrar(cifrado: string): string {
    if (!this.pareceCifrado(cifrado)) {
      throw new Error(CREDENCIAL_INVALIDA)
    }
    try {
      return decryptValue(cifrado.slice(MARCA_CIPHER_V1.length), this.contexto())
    } catch (erro) {
      throw new Error(CREDENCIAL_INVALIDA, { cause: erro })
    }
  }

  /**
   * Cifra na gravação com idempotência: valor já no formato da marca E
   * decryptável com a chave atual é regravado como está (nunca dupla-cifra);
   * qualquer outra string (inclusive texto que finga a marca) é tratada
   * como claro e cifrada — garantindo que a coluna só guarda ciphertext
   * decryptável pela chave configurada.
   */
  cifrarSeNecessario(valor: string): string {
    if (this.pareceCifrado(valor)) {
      try {
        this.decifrar(valor)
        return valor
      } catch {
        // Cifrado com outra chave ou inválido: segue como texto claro para
        // a cifra nova (a gravação resultante é sempre decryptável).
      }
    }
    return this.cifrar(valor)
  }
}
