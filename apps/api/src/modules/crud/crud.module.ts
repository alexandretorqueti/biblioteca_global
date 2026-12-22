import { Global, Module } from "@nestjs/common"
import { ModuleRef } from "@nestjs/core"
import { EnvService } from "../../config/env.service"
import { CORE_DB, type CoreDb } from "../../database/database.module"
import { AuthModule } from "../auth/auth.module"
import { RealtimeModule } from "../realtime/realtime.module"
import {
  EscopoOrganizacaoGuard,
  REPOSITORIO_TENANCY,
} from "../../../../../projects/gestao-de-tarefas-global/src/tenancy/escopo-organizacao.guard"
import { CrudController } from "./crud.controller"
import { CrudService } from "./crud.service"
import { CRUD_ESCOPO_EXTENSIONS } from "./escopo/escopo-crud.extension"
import { EscopoOrganizacaoPorSlugGuard } from "./escopo/escopo-organizacao-por-slug.guard"
import {
  GestaoTarefasGlobalEscopo,
  SLUG_GESTAO_TAREFAS_GLOBAL,
} from "./escopo/gestao-tarefas-global.escopo"
import { VitrineIaEscopo } from "./escopo/vitrine-ia.escopo"
import { MarketingglobalEscopo } from "./escopo/marketingglobal.escopo"
import { VitrineWhatsappService } from "../vitrine-whatsapp/vitrine-whatsapp.service"
import { VitrineCuponsCreditoService } from "../vitrine-publica/vitrine-cupons-credito.service"
import { CredenciaisCipherService } from "../vitrine-integracoes/credenciais-cipher.service"
import { RepositorioTenancyProjectDb } from "./escopo/repositorio-tenancy.crud"
import {
  CONECTOR_PROJETO,
  criarConectorPadrao,
  PROJECT_DB_FACTORY,
  ProjectDbFactory,
  type ConectorProjeto,
} from "./project-db.factory"
import { DynamicSchemaRegistry, SCHEMA_REGISTRY } from "./schema-registry"
import { GestaoGlobalTasksRepository, GESTAO_GLOBAL_TASKS_REPOSITORY } from "./gestao-global-tasks.repository"

@Global()
@Module({
  imports: [AuthModule, RealtimeModule],
  controllers: [CrudController],
  providers: [
    CrudService,
    GestaoGlobalTasksRepository,
    { provide: GESTAO_GLOBAL_TASKS_REPOSITORY, useExisting: GestaoGlobalTasksRepository },
    { provide: SCHEMA_REGISTRY, useClass: DynamicSchemaRegistry },
    {
      provide: CONECTOR_PROJETO,
      useFactory: criarConectorPadrao,
    },
    {
      provide: PROJECT_DB_FACTORY,
      inject: [CONECTOR_PROJETO, CORE_DB, EnvService],
      useFactory: (conector: ConectorProjeto, coreDb: CoreDb, env: EnvService) =>
        new ProjectDbFactory(conector, coreDb, env),
    },
    // Tenancy intra-projeto (gestao-de-tarefas-global): repositório do guard,
    // guard delegado + guard condicionado ao slug e extensão de escopo do CRUD.
    // Vitrine IA: extensão de garantias de campo (credenciais write-only e
    // campos de fluxo ingraváveis), também condicionada ao slug. Demais slugs
    // não são afetados (guard transparente e extensão por slug).
    {
      provide: REPOSITORIO_TENANCY,
      inject: [PROJECT_DB_FACTORY, CORE_DB],
      useFactory: (factory: ProjectDbFactory, coreDb: CoreDb) =>
        new RepositorioTenancyProjectDb(factory, coreDb, SLUG_GESTAO_TAREFAS_GLOBAL),
    },
    EscopoOrganizacaoGuard,
    EscopoOrganizacaoPorSlugGuard,
    {
      provide: CRUD_ESCOPO_EXTENSIONS,
      inject: [ModuleRef],
      // Vitrine IA (REQ-D-009): pós-escrita do painel propaga o alcance ao
      // agente pelo MESMO caminho do endpoint público. O serviço é resolvido
      // LAZY no momento da escrita (ModuleRef strict:false — padrão dos
      // proxies VITRINE_INGEST_DB/PROVISIONAMENTO_DB): sem import estático
      // CrudModule → VitrineWhatsappModule, o grafo de módulos não muda e
      // demais slugs seguem 100% inalterados (extensão keyed por slug).
      //
      // Vitrine IA (REQ-F-024): o segundo colaborador cifra credenciais na
      // gravação — mesma resolução lazy do CredenciaisCipherService (sem
      // import estático CrudModule → VitrineIntegracoesModule). Sem serviço
      // disponível a escrita FALHA alto: a coluna jamais aceita claro.
      useFactory: (moduleRef: ModuleRef) => [
        new GestaoTarefasGlobalEscopo(),
        new VitrineIaEscopo(
          async (db, linha) => {
            let whatsapp: VitrineWhatsappService
            try {
              whatsapp = moduleRef.get(VitrineWhatsappService, { strict: false })
            } catch {
              throw new Error(
                "VitrineWhatsappService indisponível — alcance do painel não propagado ao agente",
              )
            }
            await whatsapp.propagarAlcancePorConfig(db, linha)
          },
          (valor) => {
            let cipher: CredenciaisCipherService
            try {
              cipher = moduleRef.get(CredenciaisCipherService, { strict: false })
            } catch {
              throw new Error(
                "CredenciaisCipherService indisponível — credenciais não podem ser gravadas sem cifra",
              )
            }
            return cipher.cifrarSeNecessario(valor)
          },
          // Cupons (tarefa 1269/S5 — C7): saldos derivados na leitura do
          // CRUD admin pela MESMA fórmula da st3 (ledger derivado, nunca
          // coluna mutável). Resolução lazy idêntica — sem import estático
          // CrudModule → VitrinePublicaModule; serviço ausente → leitura
          // sem saldos (instância de teste), validações intactas.
          async (db, cupomId) => {
            let creditos: VitrineCuponsCreditoService
            try {
              creditos = moduleRef.get(VitrineCuponsCreditoService, { strict: false })
            } catch {
              return null
            }
            const saldo = await creditos.obterSaldoCupom(cupomId, { db })
            return saldo
              ? {
                  saldoTotalCentavos: saldo.saldoTotalCentavos,
                  saldoDisponivelCentavos: saldo.saldoDisponivelCentavos,
                }
              : null
          },
        ),
        // Marketing Global (REQ-D-014, macro #11): única regra de backend até
        // aqui — `audit_log` somente leitura. Sem colaboradores externos; os
        // demais slugs seguem inalterados (extensão keyed por slug).
        new MarketingglobalEscopo(),
      ],
    },
  ],
  exports: [
    CrudService,
    PROJECT_DB_FACTORY,
    SCHEMA_REGISTRY,
    GestaoGlobalTasksRepository,
    // O token é o que o ApiExceptionFilter injeta via @Optional/@Inject (o
    // alias local sem export deixava a injeção silenciosamente undefined no
    // APP_FILTER do AppModule — detecção automática de erro morta, 2026-12-22).
    GESTAO_GLOBAL_TASKS_REPOSITORY,
    // Tenancy (macro #2) exposto para módulos custom do mesmo projeto —
    // ex.: EscopoFluxoPorSlugGuard (fluxo da tarefa) delega ao
    // EscopoOrganizacaoGuard. REPOSITORIO_TENANCY acompanha por clareza
    // (o guard já o injeta dentro deste módulo).
    EscopoOrganizacaoGuard,
    REPOSITORIO_TENANCY,
  ],
})
export class CrudModule {}
