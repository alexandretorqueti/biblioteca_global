/**
 * @biblioteca-global/storage — object storage S3-compatível com versionamento
 * imutável `peca/rev_N` (macro #11 "Fundação", subtarefa 5 — REQ-NF-004).
 *
 * Interface única (`put/get/stat/list`) com dois drivers:
 * - `S3Driver`: protocolo S3 via HTTP assinado (minIO / S3-compatível),
 *   multipart streaming, presigned URL V4;
 * - `LocalDriver`: fallback de pasta local (dev/teste), persistente, mesmo
 *   contrato de imutabilidade e streaming.
 *
 * Chaves canônicas: `peca/{pecaId}/rev/{N}/{arquivo}` e `asset/{assetId}/{arquivo}`.
 * Regra permanente: overwrite de chave existente é PROIBIDO — regenerar cria
 * `rev_N+1` (a `rev_N` anterior permanece download-ável).
 */
export * from "./tipos"
export * from "./chaves"
export { LocalDriver, type ConfigLocal } from "./local"
export { S3Driver, type ConfigS3 } from "./s3"

import { LocalDriver, type ConfigLocal } from "./local"
import { S3Driver, type ConfigS3 } from "./s3"
import type { StorageDriver } from "./tipos"

export interface ConfigStorage {
  driver: "local" | "s3"
  /** Limite duro por objeto (default 500MB = 524288000 bytes). */
  maxBytes?: number
  local?: Omit<ConfigLocal, "maxBytes">
  s3?: Omit<ConfigS3, "maxBytes">
}

/** Factory única: escolhe o driver pela configuração (sem env no pacote). */
export function criarStorageDriver(config: ConfigStorage): StorageDriver {
  if (config.driver === "s3") {
    if (!config.s3) {
      throw new Error("criarStorageDriver: driver 's3' exige config.s3")
    }
    return new S3Driver({ ...config.s3, maxBytes: config.maxBytes })
  }
  if (!config.local) {
    throw new Error("criarStorageDriver: driver 'local' exige config.local")
  }
  return new LocalDriver({ ...config.local, maxBytes: config.maxBytes })
}
