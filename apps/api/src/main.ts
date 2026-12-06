/**
 * Bootstrap da API Biblioteca Global (PoC §6.1).
 * Prefixo /api, CORS, validação global e filtro padronizado de erros.
 */
import "reflect-metadata"
import { NestFactory } from "@nestjs/core"
import { AppModule } from "./app.module"
import { configureApp } from "./bootstrap"
import { EnvService } from "./config/env.service"
import { registrarOpenApi } from "./openapi"

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { rawBody: true })
  configureApp(app)
  const env = app.get(EnvService)
  // OpenAPI (macro #11, subtarefa 3): documento derivado dos controllers reais
  // em GET /api/openapi.json; UI em /api/docs somente fora de produção.
  // Registrar antes do listen mantém as rotas na frente do roteador do Nest.
  registrarOpenApi(app, { ui: !env.isProduction })
  await app.listen(env.apiPort)
  console.log(`API Biblioteca Global em http://localhost:${env.apiPort}/api`)
}

void bootstrap()
