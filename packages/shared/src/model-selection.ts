/**
 * Seleção de modelos de IA por projeto e tipo de agente (2026-08-21).
 *
 * Cada projeto escolhe quais modelos serão usados para cada tipo de agente
 * (DEV, ANALYST, MONITOR e, desde a migration 0139/2026-12-15, POSTDEPLOY —
 * cadeia OPCIONAL da auditoria pós-deploy; projetos existentes podem não ter
 * nenhuma linha POSTDEPLOY e o motor cai no fallback MONITOR). As entradas são
 * ordenadas (`ordem` 1 = primeiro preferido); o motor usa a primeira entrada
 * `enabled` para cada tipo.
 *
 * Contratos espelhados do motor (GerenteAgentes `packages/contracts/src/model-selection`),
 * mantendo o mesmo shape Zod para o front da Biblioteca Global.
 *
 * NOTA: desde a migration 0146, a configuração GLOBAL de modelos também inclui
 * a fila POSTDEPLOY (contrato compartilhado em
 * projects/gerenteagentes/src/shared/global-model-selection.ts): o PUT global
 * persiste as 4 filas e propaga todas para project_model_selection dos projetos
 * ativos. Este módulo Zod descreve a seleção POR PROJETO (hoje com 4 tipos).
 */
import { z } from "zod"

export const ModelSelectionTipoSchema = z.enum(["DEV", "ANALYST", "MONITOR", "POSTDEPLOY"])

export type ModelSelectionTipo = z.infer<typeof ModelSelectionTipoSchema>

export const ModelSelectionEntrySchema = z
  .object({
    ordem: z.number().int().min(1),
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1),
    enabled: z.boolean().default(true),
  })
  .strict()

export type ModelSelectionEntry = z.infer<typeof ModelSelectionEntrySchema>

export const ProjectModelSelectionSchema = z
  .object({
    projectKey: z.string().trim().min(1),
    tipo: ModelSelectionTipoSchema,
    entries: z.array(ModelSelectionEntrySchema).min(1),
  })
  .strict()

export type ProjectModelSelection = z.infer<typeof ProjectModelSelectionSchema>
