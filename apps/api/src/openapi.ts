/**
 * OpenAPI — documentação da API gerada no bootstrap (macro #11, posição 12/14,
 * subtarefa 3 — REQ-NF-007/UC-10).
 *
 * O documento NÃO é um arquivo estático commitado: é derivado em runtime das
 * metadatas reais dos controllers (mesma varredura do roteador do Nest), então
 * ele nasce sincronizado com as rotas. A prova de sincronia fica no e2e
 * anti-drift `src/__tests__/openapi.spec.ts`, que falha se alguma rota da
 * facade de agente (AgenteApiController) sair do documento.
 *
 * Superfície exposta:
 * - `GET /api/openapi.json` — documento JSON em qualquer ambiente;
 * - `GET /api/docs`         — Swagger UI, somente fora de produção
 *   (main.ts passa `ui: !env.isProduction`).
 *
 * Auth documentada (facade de agentes, subtarefa 2): securityScheme
 * `api-key` do tipo `apiKey` em header `x-api-key`; sessões do painel usam
 * `jwt` (bearer). As decorations vivem nos controllers — aqui só o builder.
 *
 * Registro: as rotas abaixo são registradas no express ANTES do `app.init()`
 * (mesmo mecanismo do SwaggerModule.setup), portanto não são sombreadas pelo
 * catch-all `:slug/:resource` do CrudModule — que, aliás, exige 2+ segmentos
 * e jamais casaria com um path de 1 segmento.
 */
import type { INestApplication } from "@nestjs/common"
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from "@nestjs/swagger"

import { HEADER_API_KEY } from "./common/guards/chave-api-key-negada.guard"

/** Espelha `app.setGlobalPrefix("api")` de bootstrap.ts — rotas express cruas precisam do prefixo explícito. */
export const PREFIXO_GLOBAL = "api"
export const CAMINHO_DOCUMENTO = `/${PREFIXO_GLOBAL}/openapi.json`
export const CAMINHO_UI = `/${PREFIXO_GLOBAL}/docs`

/** Chaves em `components.securitySchemes` (usadas por @ApiSecurity nos controllers). */
export const SCHEME_API_KEY = "api-key"
export const SCHEME_JWT = "jwt"

/** Um documento por instância de app (testes criam apps em série; nunca reaproveitar entre apps). */
const documentos = new WeakMap<object, OpenAPIObject>()

export function criarDocumentoOpenApi(app: INestApplication): OpenAPIObject {
  const existente = documentos.get(app as unknown as object)
  if (existente) return existente
  const config = new DocumentBuilder()
    .setTitle("Biblioteca Global — API (Marketing Global)")
    .setDescription(
      "API do painel (sessão JWT) e facade de agentes (API key de serviço com papel " +
        "Produtor). A facade de agentes cria briefs sempre como rascunho (UC-10), " +
        "consulta jobs e artefatos (REQ-F-005) e transiciona job `gerando → pronta`; " +
        "aprovação humana e publicação NÃO são expostas a agentes.",
    )
    .setVersion("1.0.0")
    .addApiKey(
      {
        type: "apiKey",
        name: HEADER_API_KEY,
        in: "header",
        description:
          "API key de serviço (papel Produtor). Escopos da facade: briefs:criar, " +
          "jobs:ler, jobs:transicionar, artefatos:ler. Sem key → 401; key válida " +
          "sem o escopo da rota → 403. O valor da key nunca aparece em logs/auditoria.",
      },
      SCHEME_API_KEY,
    )
    .addBearerAuth(
      {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "Sessão de usuário do painel (auth única da Biblioteca).",
      },
      SCHEME_JWT,
    )
    .build()
  const documento = SwaggerModule.createDocument(app, config)
  documentos.set(app as unknown as object, documento)
  return documento
}

/**
 * Registra `/api/openapi.json` (e `/api/docs` quando `ui: true`) e devolve o
 * documento gerado. Chamar ANTES de `app.listen()`/`app.init()` — garante que
 * as rotas cruas precedem o roteador do Nest no stack do express.
 */
export function registrarOpenApi(
  app: INestApplication,
  opts: { ui: boolean },
): OpenAPIObject {
  const documento = criarDocumentoOpenApi(app)
  const express = app.getHttpAdapter().getInstance() as {
    get: (
      caminho: string,
      handler: (req: unknown, res: { json: (corpo: unknown) => unknown }) => void,
    ) => void
  }
  express.get(CAMINHO_DOCUMENTO, (_req, res) => {
    res.json(documento)
  })
  if (opts.ui) {
    SwaggerModule.setup(`${PREFIXO_GLOBAL}/docs`, app, documento, {
      swaggerOptions: { persistAuthorization: true },
    })
  }
  return documento
}
