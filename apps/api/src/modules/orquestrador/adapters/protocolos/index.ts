/**
 * Registro dos protocolos padrão do registry (macro #11, subtarefa 1).
 * Ordem importa: o primeiro que `detecta` vence e `http_json` fecha a lista
 * como fallback universal — assim uma linha nova de `provedores_modelos`
 * sempre encontra um adapter sem nenhuma mudança de código.
 */
import type { ImplementacaoProtocolo } from "../contratos"
import { protocoloComfyui } from "./comfyui"
import { protocoloHttpJson } from "./http-json"
import { protocoloOpenaiCompat } from "./openai-compat"

export { protocoloComfyui, protocoloHttpJson, protocoloOpenaiCompat }

export const PROTOCOLOS_PADRAO: ImplementacaoProtocolo[] = [
  protocoloOpenaiCompat,
  protocoloComfyui,
  protocoloHttpJson,
]
