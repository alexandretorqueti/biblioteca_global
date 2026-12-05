/**
 * Registry dos adapters concretos da subtarefa 2 (macro #11).
 *
 * `registrarAdaptersConcretos(registry)` insere as implementações ESPECÍFICAS
 * na frente dos protocolos genéricos da subtarefa 1. A detecção é por FORMA
 * de rota (nunca por fornecedor no hostname), então:
 * - linha llm com rota `/api/...`        → ollama (API nativa de generate);
 * - linha image com rota `images/…`      → geração por contagem de imagens;
 * - linha image com forma ComfyUI        → workflow com prompt §3a validado;
 * - linha video com rota `/videos`       → job assíncrono com polling;
 * - linha tts em host base/`/v1`         → áudio speech com voz da config;
 * - qualquer outra linha segue os protocolos genéricos (openai_compat,
 *   comfyui, http_json) exatamente como na subtarefa 1.
 *
 * Adicionar MODELO novo continua sendo apenas INSERT em `provedores_modelos`;
 * nenhum endpoint, porta ou segredo vive aqui.
 */
import type { ImplementacaoProtocolo } from "../contratos"
import type { ProvedorRegistry } from "../registry"
import { protocoloOllamaLlm } from "./ollama"
import { protocoloGptImage } from "./gpt-image"
import { protocoloFluxComfy } from "./flux-comfy"
import { protocoloSoraVideo } from "./sora"
import { protocoloPhononTts } from "./phonon-tts"

/** Ordem de interesse: o último registrado (phonon) fica na frente. */
export const PROTOCOLOS_CONCRETOS: readonly ImplementacaoProtocolo[] = [
  protocoloPhononTts,
  protocoloFluxComfy,
  protocoloGptImage,
  protocoloOllamaLlm,
  protocoloSoraVideo,
]

export function registrarAdaptersConcretos(registry: ProvedorRegistry): void {
  // Cada registro com `antes=true` dá preferência ao específico sobre o
  // genérico; iterar de trás para frente deixa a lista final na ordem de
  // PROTOCOLOS_CONCRETOS.
  for (let i = PROTOCOLOS_CONCRETOS.length - 1; i >= 0; i--) {
    registry.registrarProtocolo(PROTOCOLOS_CONCRETOS[i]!, true)
  }
}

export { AdapterConcreto } from "./base"
export { OllamaLlmAdapter, protocoloOllamaLlm, rotaOllamaNativa } from "./ollama"
export { GptImageAdapter, protocoloGptImage, rotaImagemGenerations } from "./gpt-image"
export {
  FluxComfyAdapter,
  protocoloFluxComfy,
  montarPromptFlux,
  validarDimensoes,
  DIMENSOES_SHORT_916,
  TEMPLATE_PADRAO_FLUX,
} from "./flux-comfy"
export { SoraAdapter, protocoloSoraVideo, rotaSora } from "./sora"
export {
  PhononTtsAdapter,
  protocoloPhononTts,
  rotaSpeech,
  VOZ_PADRAO_TTS,
} from "./phonon-tts"
export { lerDuracaoMp3 } from "./duracao-mp3"
