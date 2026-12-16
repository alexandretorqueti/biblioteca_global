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
 * ATENÇÃO: a configuração GLOBAL de modelos (global_model_selection e a
 * propagação saveGlobalModelSelection) permanece com exatamente os 3 tipos
 * DEV/ANALYST/MONITOR — 'POSTDEPLOY' existe apenas na seleção POR PROJETO.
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
