/**
 * VitrineIngestModule — ingest de conhecimento pós-pagamento da vitrine
 * (vitrine-ia — macro #10, posição 6/11 — subtarefa 1).
 *
 * Sem controllers: o gatilho é interno (webhook de `VitrinePedidosService`);
 * expor rota de ingest anteciparia escopo e criaria superfície pública.
 *
 * Direção de dependência (decisão da subtarefa): vitrine-publica →
 * vitrine-ingest, NUNCA o contrário. Por isso este módulo NÃO importa
 * `VitrinePublicaModule`: o resolvedor de banco injeta um proxy LAZY
 * (`VITRINE_INGEST_DB`) que, só no momento da chamada (pós-boot, sempre
 * dentro do contexto do webhook), resolve `VitrinePublicaService` pelo
 * `ModuleRef` com `strict: false` — reutilizando exatamente
 * `obterDbProjeto()` canônico (slug → CORE_DB → ProjectDbFactory + cache).
 * A importação de `vitrine-publica.service` aqui é de arquivo/tipo, não de
 * módulo Nest — o grafo de módulos continua acíclico.
 *
 * `EnvModule` fornece o `EnvService` (VITRINE_DOCUMENTOS_DIR /
 * VITRINE_INGEST_MAX_CARACTERES / VITRINE_INGEST_TIMEOUT_MS — RF-22).
 * O módulo não registra rotas, então sua posição no array de imports do
 * AppModule é irrelevante para o stack do Express.
 */
import { Module } from "@nestjs/common"
import { ModuleRef } from "@nestjs/core"
import { EnvModule } from "../../config/env.module"
import { VitrinePublicaService } from "../vitrine-publica/vitrine-publica.service"
import {
  VITRINE_INGEST_DB,
  VitrineIngestService,
  type VitrineIngestDb,
} from "./vitrine-ingest.service"

@Module({
  imports: [EnvModule],
  providers: [
    VitrineIngestService,
    {
      provide: VITRINE_INGEST_DB,
      inject: [ModuleRef],
      useFactory: (moduleRef: ModuleRef): VitrineIngestDb => ({
        obterDbProjeto: async () => {
          const vitrine = moduleRef.get(VitrinePublicaService, {
            strict: false,
          }) as VitrinePublicaService | undefined
          if (!vitrine) {
            throw new Error(
              "VitrinePublicaService indisponível — ingest não resolveu o banco do projeto",
            )
          }
          return vitrine.obterDbProjeto()
        },
      }),
    },
  ],
  exports: [VitrineIngestService, VITRINE_INGEST_DB],
})
export class VitrineIngestModule {}
