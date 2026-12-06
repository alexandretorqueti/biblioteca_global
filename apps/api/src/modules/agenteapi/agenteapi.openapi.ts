/**
 * Schemas OpenAPI da facade de agente (macro #11, posição 12/14, subtarefa 3
 * — REQ-NF-007/UC-10).
 *
 * Por que schemas inline: os corpos chegam `unknown` ao controller e são
 * validados no AgenteapiService (sem DTO de classe), então a reflection do
 * swagger não deriva nada sozinho. Estes objetos espelham exatamente as
 * regras do service (limites, enums, campos ignorados) — importar os enums
 * do service mantém os dois lados no mesmo source of truth.
 *
 * O documento final (paths × verbos × respostas) é conferido contra as
 * metadatas reais do controller pelo e2e anti-drift
 * `apps/api/src/__tests__/openapi.spec.ts`.
 */
import type { SchemaObject } from "@nestjs/swagger"

import { FORMATOS_BRIEF, OBJETIVOS_BRIEF, STATUS_JOB_LEITURA } from "./agenteapi.service"

/** POST /api/briefs — corpo aceito (campos extras são ignorados pelo service). */
export const SCHEMA_BRIEF_ENTRADA: SchemaObject = {
  type: "object",
  required: ["titulo", "tema", "objetivo", "formato"],
  additionalProperties: true,
  properties: {
    titulo: { type: "string", minLength: 1, maxLength: 500 },
    tema: { type: "string", minLength: 1, maxLength: 4000 },
    objetivo: { type: "string", enum: [...OBJETIVOS_BRIEF] },
    formato: { type: "string", enum: [...FORMATOS_BRIEF] },
    campanhaId: { type: "integer", minimum: 1, nullable: true },
    canalId: { type: "integer", minimum: 1, nullable: true },
    prazo: {
      type: "string",
      pattern: "^\\d{4}-\\d{2}-\\d{2}$",
      description: "Data desejada de entrega, formato AAAA-MM-DD.",
      nullable: true,
    },
    observacoes: { type: "string", maxLength: 4000, nullable: true },
    modeloOverrides: {
      type: "object",
      additionalProperties: true,
      description: "Override de modelo por etapa do pipeline (opcional).",
      nullable: true,
    },
    status: {
      type: "string",
      description:
        'Aceito e IGNORADO: briefs criados por agente nascem sempre como "rascunho" ' +
        "(UC-10); mudança de status só via aprovação humana (JWT).",
    },
  },
}

/** Resposta 201 de POST /api/briefs (`nota` só quando o cliente enviou status divergente). */
export const SCHEMA_BRIEF_CRIADO: SchemaObject = {
  type: "object",
  required: ["brief"],
  properties: {
    brief: {
      type: "object",
      properties: {
        id: { type: "integer" },
        titulo: { type: "string" },
        tema: { type: "string" },
        objetivo: { type: "string" },
        formato: { type: "string" },
        campanhaId: { type: "integer", nullable: true },
        canalId: { type: "integer", nullable: true },
        prazo: { type: "string", nullable: true },
        observacoes: { type: "string", nullable: true },
        status: { type: "string", description: 'Sempre "rascunho".' },
        criadoPor: {
          type: "string",
          description: 'Sempre "agente:<label da API key>" — atribuição da autoria.',
        },
      },
    },
    nota: {
      type: "string",
      description: "Presente quando o payload pediu status: nota explicando que foi ignorado.",
    },
  },
}

/** Projeção pública de job (sem `logs`, lease e idempotency — internos da fila). */
export const SCHEMA_JOB: SchemaObject = {
  type: "object",
  required: ["id"],
  properties: {
    id: { type: "integer" },
    briefId: { type: "integer", nullable: true },
    tipo: { type: "string", nullable: true },
    provider: { type: "string", nullable: true },
    modelo: { type: "string", nullable: true },
    prompt: { type: "string", nullable: true },
    promptFinal: { type: "string", nullable: true },
    status: { type: "string", enum: [...STATUS_JOB_LEITURA], nullable: true },
    attempt: { type: "integer", nullable: true },
    rev: { type: "integer", description: "Revisão imutável da peça (regenerar = rev+1).", nullable: true },
    custoEstimadoCentavos: { type: "integer", nullable: true },
    custoRealCentavos: { type: "integer", nullable: true },
    tokensUsados: { type: "integer", nullable: true },
    duracaoSegundos: { type: "number", nullable: true },
    inicio: { type: "string", format: "date-time", nullable: true },
    fim: { type: "string", format: "date-time", nullable: true },
  },
}

/** PATCH /api/jobs/{id} — corpo opcional; única transição exposta é `gerando → pronta`. */
export const SCHEMA_JOB_PATCH: SchemaObject = {
  type: "object",
  additionalProperties: true,
  properties: {
    status: {
      type: "string",
      description:
        'Somente "pronta"/"pronto" (ou ausente, que implica "pronta"). ' +
        "Qualquer outro destino → 409 (a rota não é um PATCH genérico).",
    },
  },
}

/** Resposta 200 de PATCH /api/jobs/{id}. */
export const SCHEMA_JOB_PRONTO: SchemaObject = {
  type: "object",
  required: ["jobId", "jobStatus"],
  properties: {
    jobId: { type: "integer" },
    jobStatus: { type: "string", enum: ["pronto"] },
    pecaId: { type: "integer", nullable: true },
    pecaStatus: {
      type: "string",
      description: "Status da peça vinculada após o gate de checklist (§11 do Manual Global).",
      nullable: true,
    },
    rev: { type: "integer", nullable: true },
  },
}

/** Objeto de artefato publicado (object storage — somente leitura na facade). */
export const SCHEMA_ARTEFATO: SchemaObject = {
  type: "object",
  required: ["chave", "byteSize"],
  properties: {
    chave: { type: "string", description: "Chave do objeto no storage (ex.: peca/<id>/rev_<n>.mp4)." },
    byteSize: { type: "integer" },
    contentType: { type: "string" },
    ultimoModificado: { type: "string", format: "date-time" },
  },
}

/**
 * Erros da facade. Shapes reais: BadRequest/NotFound → `{ message, statusCode?, error? }`
 * (filtro global); 409 de transição → `{ erro, motivo, de, para }`; 401/403 dos
 * guards → `{ message }` + nota de escopo quando aplicável.
 */
export const SCHEMA_ERRO: SchemaObject = {
  type: "object",
  properties: {
    message: { type: "string" },
    statusCode: { type: "integer" },
    error: { type: "string" },
    erro: { type: "string", description: "Código de domínio (ex.: transicao_invalida) no 409." },
    motivo: { type: "string", description: "Motivo da recusa no 409." },
    de: { type: "string", description: "Status origem da transição recusada (409)." },
    para: { type: "string", description: "Status destino pretendido (409)." },
  },
  additionalProperties: true,
}
