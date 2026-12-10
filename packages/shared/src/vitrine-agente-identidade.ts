/**
 * Identidade pública do agente de IA (tarefa "Melhorias no chat do atendente
 * virtual", subtarefa 1) — o nome e a foto com os quais a IA se apresenta na
 * janela de chat do cliente. Contrato de saída do backend (rotas do atendimento
 * na subtarefa 2); a fonte dos dados é `pedidos.nome_agente`/`pedidos.foto_ia`
 * (schema.ts do projeto vitrine).
 *
 * Aditivo por design: campos `null` significam "não configurado" e a UI usa o
 * padrão (robô genérico / nome do negócio) — nunca dado inventado no cliente.
 */
import { z } from "zod"

/**
 * Identidade publicada ao widget de chat. `.strict()`: campo novo no backend
 * não vaza para a UI sem decisão de contrato.
 */
export const agenteIdentidadePublicaSchema = z
  .object({
    /** Nome escolhido pelo cliente (`pedidos.nome_agente`); null = sem nome. */
    nome: z.string().nullable(),
    /** Foto em data URL base64 (`pedidos.foto_ia`); null = robô padrão. */
    fotoDataUrl: z.string().nullable(),
  })
  .strict()
export type AgenteIdentidadePublica = z.infer<
  typeof agenteIdentidadePublicaSchema
>
