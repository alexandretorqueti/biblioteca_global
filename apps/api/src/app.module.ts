import { Module } from "@nestjs/common"
import { APP_FILTER, APP_GUARD } from "@nestjs/core"
import { ConfigModule } from "@nestjs/config"
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler"
import { resolve } from "node:path"
import { ApiExceptionFilter } from "./common/filters/api-exception.filter"
import { RateLimitBaseGuard, RateLimitModule } from "./common/rate-limit"
import { EnvModule } from "./config/env.module"
import { DatabaseModule } from "./database/database.module"
import { AuthModule } from "./modules/auth/auth.module"
import { CrudModule } from "./modules/crud/crud.module"
import { ProjetosModule } from "./modules/projetos/projetos.module"
import { ProvisionModule } from "./modules/provision/provision.module"
import { UsuariosModule } from "./modules/usuarios/usuarios.module"
import { GerenteAgentesModule } from "../../../projects/gerenteagentes/api/gerenteagentes.module"
import { RealtimeModule } from "./modules/realtime/realtime.module"
import { EncomendasRegistroModule } from "./modules/encomendas-registro/encomendas-registro.module"
import { EncomendasMoradorModule } from "./modules/encomendas-morador/encomendas-morador.module"
import { NotificacoesMoradorModule } from "./modules/notificacoes-morador/notificacoes-morador.module"
import { PainelPortariaModule } from "./modules/painel-portaria/painel-portaria.module"
import { OcorrenciasModule } from "./modules/ocorrencias/ocorrencias.module"
import { HelpDeskModule } from "./modules/helpdesk/helpdesk.module"
import { LgpdModule } from "./modules/lgpd/lgpd.module"
import { LogsLoginModule } from "./modules/logs-login/logs-login.module"
import { BillingModule } from "./modules/billing/billing.module"
import { VendasModule } from "./modules/vendas/vendas.module"
import { TransbordoModule } from "./modules/transbordo/transbordo.module"
import { TenantsModule } from "./modules/tenants/tenants.module"
import { ForjadorModule } from "./modules/forjador/forjador.module"
import { PainelTenantModule } from "./modules/painel-tenant/painel-tenant.module"
import { CanaisWhatsappModule } from "./modules/canais-whatsapp/canais-whatsapp.module"
import { GestaoTarefasGlobalFluxoModule } from "./modules/gestao-tarefas-global-fluxo/gestao-tarefas-global-fluxo.module"
import { GestaoTarefasGlobalAnexosModule } from "./modules/gestao-tarefas-global-anexos/gestao-tarefas-global-anexos.module"
import { GestaoTarefasGlobalRecorrenciaModule } from "./modules/gestao-tarefas-global-recorrencia/gestao-tarefas-global-recorrencia.module"
import { GestaoTarefasGlobalNotificacoesModule } from "./modules/gestao-tarefas-global-notificacoes/gestao-tarefas-global-notificacoes.module"
import { GestaoTarefasGlobalVisoesModule } from "./modules/gestao-tarefas-global-visoes/gestao-tarefas-global-visoes.module"
import { CofreModule } from "./modules/cofre/cofre.module"
import { ApiKeysModule } from "./modules/apikeys/apikeys.module"
import { AgenteApiModule } from "./modules/agenteapi/agenteapi.module"
import { SeriesModule } from "./modules/series/series.module"
import { FluxoModule } from "./modules/fluxo/fluxo.module"
import { AgendaModule } from "./modules/agenda/agenda.module"
import { AnalyticsModule } from "./modules/analytics/analytics.module"
import { ContasModule } from "./modules/contas/contas.module"
import { YoutubeModule } from "./modules/youtube/youtube.module"
import { AssetsModule } from "./modules/assets/assets.module"
import { OrquestradorModule } from "./modules/orquestrador/orquestrador.module"
import { AprovacaoModule } from "./modules/aprovacao/aprovacao.module"
import { StorageModule } from "./modules/storage/storage.module"
import { GestaoOrganizacoesModule } from "./modules/gestao-organizacoes/gestao-organizacoes.module"
import { VitrinePublicaModule } from "./modules/vitrine-publica/vitrine-publica.module"
import { VitrinePedidosEmailModule } from "./modules/vitrine-publica/vitrine-pedidos-email.module"
import { VitrinePersonalidadeModule } from "./modules/vitrine-personalidade/vitrine-personalidade.module"
import { VitrineIngestModule } from "./modules/vitrine-ingest/vitrine-ingest.module"
import { VitrineProvisionamentoModule } from "./modules/vitrine-provisionamento/vitrine-provisionamento.module"
import { VitrineWhatsappModule } from "./modules/vitrine-whatsapp/vitrine-whatsapp.module"
import { VitrineIntegracoesModule } from "./modules/vitrine-integracoes/vitrine-integracoes.module"
import { VitrinePlanosAdminModule } from "./modules/vitrine-planos-admin/vitrine-planos-admin.module"
import { VitrineClienteModule } from "./modules/vitrine-cliente/vitrine-cliente.module"

@Module({
  imports: [
    // Vitrine pública (macro #10): GET /api/vitrine/conteudo sem auth. PRIMEIRO
    // no array: a ordem de descoberta de módulos define a ordem das rotas no
    // Express, e `/api/:slug/:resource` (CrudModule) sombreia qualquer rota
    // registrada depois dele (verificado empiricamente — dump do stack).
    VitrinePublicaModule,
    // Consumidor interno do contrato do gerador de personalidades (macro #10,
    // posição 5/11 — subtarefa 2): sem rotas, ordem irrelevante no stack.
    VitrinePersonalidadeModule,
    // Ingest de conhecimento pós-pagamento (macro #10, posição 6/11 —
    // subtarefa 1): sem rotas, ordem irrelevante no stack; o gatilho é o
    // webhook de VitrinePedidosService (VitrinePublicaModule importa este).
    VitrineIngestModule,
    // Bridge do OpenClaw Console (macro #10, posição 7/11 — subtarefa 1):
    // sem rotas, ordem irrelevante no stack; o worker (subtarefa 2) injeta
    // o VitrineProvisionamentoService.
    VitrineProvisionamentoModule,
    // E-mails de pedido da vitrine (tarefa 1158): sem rotas, ordem
    // irrelevante no stack; VitrinePublicaModule e VitrineProvisionamentoModule
    // importam este módulo nos pontos de escrita de status.
    VitrinePedidosEmailModule,
    // Canal WhatsApp da vitrine (macro #10, posição 8/11): registra rotas
    // públicas sob `vitrine/pedidos/:token/whatsapp*` — ANTES do CrudModule
    // (mesma lição de ordem do VitrinePublicaModule: rotas estáticas sob
    // `vitrine/` vencem o padrão `:slug/:resource`).
    VitrineWhatsappModule,
    // Cifra write-only de credenciais + contrato de cadastro de integrações
    // (macro #10, posição 9/11 — subtarefa 1): sem rotas, ordem irrelevante
    // no stack; a extensão de escopo do CRUD resolve o serviço via ModuleRef.
    VitrineIntegracoesModule,
    // Admin do pricing single-source (pricing-ssot, R3): rotas autenticadas
    // sob `vitrine/planos-produto*` e `vitrine/planos*` — ANTES do CrudModule
    // (mesma lição de ordem do VitrinePublicaModule: estáticas sob `vitrine/`
    // vencem o padrão `:slug/:resource`).
    VitrinePlanosAdminModule,
    // Ambiente administrativo do cliente (subtarefa 1): GET `vitrine/cliente/me`
    // autenticado — ANTES do CrudModule (mesma lição de ordem: estáticas sob
    // `vitrine/` vencem o padrão `:slug/:resource`).
    VitrineClienteModule,
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: [".env", resolve(__dirname, "..", "..", "..", ".env")],
    }),
    // Limite global folgado; o login tem limite próprio mais rígido.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }]),
    EnvModule,
    // Rate-limit BASE da infra (macro #11, subtarefa 3): sem rotas; o guard é
    // ligado como APP_GUARD abaixo, depois do ThrottlerGuard global.
    RateLimitModule,
    DatabaseModule,
    AuthModule,
    UsuariosModule,
    ProjetosModule,
    ProvisionModule,
    GerenteAgentesModule,
    RealtimeModule,
    EncomendasRegistroModule,
    EncomendasMoradorModule,
    NotificacoesMoradorModule,
    PainelPortariaModule,
    OcorrenciasModule,
    // Gestão de organizações/colaboradores (gestao-de-tarefas-global, macro #10):
    // rotas `:slug/admin/...` (literal `admin`) — registradas ANTES do primeiro
    // importador estático de CrudModule (HelpDesk). O scanner do Nest insere
    // CrudModule no grafo durante o DFS das dependências de HelpDesk e o
    // RoutesScanner registra controllers nessa ordem — qualquer módulo que
    // apareça depois (ou importe CrudModule) tem rotas de 3+ segmentos
    // sombreadas por `:slug/:resource/:id`. Este módulo NÃO importa
    // CrudModule: PROJECT_DB_FACTORY/EscopoOrganizacaoGuard chegam via
    // @Global. (evidência 2026-12-02: stack Express com import de CrudModule
    // → admin em ~#218 após CRUD em ~#170 → GET `:slug/admin/...` 404).
    GestaoOrganizacoesModule,
    // Agenda editorial (macro #11, "Agenda editorial", subtarefa 1):
    // POST /api/agenda/{agendar,reagendar,proxima-janela} — só peça aprovada
    // agenda (MaquinaFluxoService §10 reutilizada), publicação 'agendada' +
    // transição da peça + audit_log com shortlink UTM na MESMA transação.
    // Desde a subtarefa 5 o módulo também expõe a rota PÚBLICA
    // GET /api/p/:code (shortlink UTM com contagem de cliques) — 2 segmentos,
    // mesma regra de ordem abaixo (estática `p/:code` vence `:slug/:resource`).
    // Ordem IMPORTANTE: ANTES do HelpDeskModule — `agenda/agendar` tem 2
    // segmentos e o DFS do HelpDesk injeta o CrudModule (catch-all POST
    // `:slug/:resource`) no stack ~#185; registrado depois, o CRUD sombreia a
    // rota (evidência dump 2026-12-05: agenda idx 246 > crud post idx 185 —
    // mesma lição do GestaoOrganizacoesModule acima). Fluxo/Orquestrador são
    // 3 segmentos/sobrevivem à regra própria; este é o precedente das rotas
    // autenticadas de 2 segmentos deste projeto.
    AgendaModule,
    // Analytics (macro #11, "Analytics", subtarefa 1): GET /api/analytics/
    // {pecas,ranking,resumo} e PATCH /api/analytics/publicacoes/:id/metricas
    // — mesmas regras de ordem da Agenda: estáticas sob `analytics/` vencem
    // o catch-all `:slug/:resource` do CrudModule quando registradas antes
    // do HelpDesk (primeiro importador do CrudModule).
    AnalyticsModule,
    // Contas e canais (macro #11, subtarefa 1): POST /api/contas/:id/{conectar,
    // desconectar} — credencial só no cofre (ponteiro `conta/<id>/oauth`).
    // Ordem IMPORTANTE: ANTES do HelpDeskModule, primeiro importador do
    // CrudModule — mesma regra das estáticas de AgendaModule acima (o DFS do
    // HelpDesk injeta o CrudModule no stack; registrado depois, o padrão
    // `:slug/:resource` sombreia a rota). CofreModule é importado pelo
    // ContasModule (CofreService exportado); a instância é a mesma do item
    // próprio abaixo — Nest deduplica módulos por classe.
    ContasModule,
    // OAuth2 YouTube (macro #11, pos. 13/14, subtarefa 1 — REQ-F-022/REQ-F-024):
    // GET/POST /api/contas/:id/youtube/authorize (admin) e GET público
    // /api/youtube/oauth/callback — tokens cifrados no cofre (`conta/<id>/oauth`),
    // conta recebe ponteiro + status. Ordem: ANTES do HelpDeskModule (primeiro
    // importador do CrudModule) — `youtube/oauth/callback` tem 3 segmentos e o
    // catch-all `:slug/:resource/:id` sombrearia (mesma lição de
    // Agenda/Analytics/Contas, dump 2026-12-05). Posição estável: logo após
    // ContasModule (sua irmã de credenciais), antes de AssetsModule — as specs
    // de ordem (assets.spec) pinam Contas < Assets, relação preservada.
    // Não importa CrudModule: PROJECT_DB_FACTORY chega via @Global.
    YoutubeModule,
    // Biblioteca de assets (macro #11, "Biblioteca de assets", subtarefa 2):
    // GET /api/:slug/assets/busca — busca facetada paginada (REQ-F-033).
    // A rota começa em `:slug` e tem 3 segmentos: o catch-all
    // `:slug/:resource/:id` do CrudController sombrearia `…/assets/busca`
    // (`resource=assets, id=busca`) se este módulo viesse depois. Ordem
    // IMPORTANTE e ESTÁVEL: depois de ContasModule e ANTES do HelpDeskModule
    // (primeiro importador do CrudModule) — mesma lição de Agenda/Analytics
    // (dump 2026-12-05) e lesson-learned macro-9 (specs vizinhas pinam a
    // ordem com indexOf; mover este registro muda o índice das demais
    // entradas e exige revalidá-las). Spec anti-shadowing em
    // `assets/__tests__/assets.spec.ts`. Não importa CrudModule:
    // PROJECT_DB_FACTORY chega via @Global; AuthModule entra para a tríade
    // de guards (gate DI do app-module-di.spec).
    AssetsModule,
    // API de agentes (macro #11, posição 12/14, subtarefa 2 — UC-10/
    // REQ-F-003/REQ-NF-007): facade do papel Produtor autenticada por API key
    // (header x-api-key) — POST /api/briefs (sempre rascunho), GET /api/jobs,
    // GET /api/artefatos (storage somente-leitura) e PATCH /api/jobs/:id
    // (única aresta exposta: gerando → pronta, via máquina-fluxo + checklist
    // §11). `GET /api/jobs/:id` e `GET /api/artefatos/stat` têm 2 segmentos:
    // registrados ANTES do HelpDeskModule (primeiro importador do CrudModule)
    // para o catch-all `:slug/:resource` não sombrear a facade — mesma lição
    // de Agenda/Analytics/Assets (dump 2026-12-05). Projeto pinado
    // server-side em `marketingglobal`; gatilho de geração/aprovação/
    // publicação seguem JWT-only (ChaveApiKeyNegadaGuard devolve 403 on-key).
    AgenteApiModule,
    // Série programática UC-06 (macro #11 pos. 12/14, subtarefa 4):
    // `POST /api/series` estático — ANTES do HelpDeskModule/CrudModule para o
    // catch-all `:slug/:resource` não sombrear (mesma lição de agenda/analytics).
    SeriesModule,
    HelpDeskModule,
    LgpdModule,
    LogsLoginModule,
    BillingModule,
    VendasModule,
    TransbordoModule,
    TenantsModule,
    ForjadorModule,
    PainelTenantModule,
    CanaisWhatsappModule,
    // Fluxo custom da tarefa (gestao-de-tarefas-global): rotas
    // :slug/tarefas/:id/... mais específicas que o CRUD — casadas antes.
    GestaoTarefasGlobalFluxoModule,
    // Anexos de tarefas (gestao-de-tarefas-global): rotas
    // :slug/tarefas/:id/anexos[...] mais específicas que o CRUD — casadas antes.
    GestaoTarefasGlobalAnexosModule,
    // Agendador do motor de recorrência (gestao-de-tarefas-global): sem rotas,
    // apenas o timer de geração (macro 4, subtarefa 3).
    GestaoTarefasGlobalRecorrenciaModule,
    // Agendador do motor de lembretes (gestao-de-tarefas-global): sem rotas,
    // apenas o timer de disparo (macro 5, subtarefa 1).
    GestaoTarefasGlobalNotificacoesModule,
    // Visões por área/categoria (gestao-de-tarefas-global): rotas
    // :slug/visoes/... mais específicas que o CRUD — casadas antes.
    GestaoTarefasGlobalVisoesModule,
    // Cofre cifrado server-side (macro #11 "Fundação", subtarefa 4): rotas
    // estáticas `cofre/segredos*` — registradas ANTES do CrudModule para
    // vencer o padrão `:slug/:resource` (o CRUD genérico ainda existe para as
    // demais entidades; os resources `cofre` e `api_keys` são vetados na
    // extensão de escopo do marketingglobal). O guard BASE de rate-limit já
    // cobre o prefixo `cofre`.
    // Não importa CrudModule: PROJECT_DB_FACTORY chega via @Global.
    CofreModule,
    // API key de serviço para agentes (macro #11, posição 12/14, subtarefa 1
    // — UC-10/REQ-NF-007): rotas estáticas `apikeys*` registradas ANTES do
    // CrudModule (mesma regra de `cofre`); o resource `api_keys` é vetado na
    // extensão de escopo do marketingglobal — esta é a única superfície de
    // gestão (criação/rotação admin|gerente, revogação admin; token exibido
    // uma única vez; tudo em audit_log). Importa CofreModule (cofre = cópia
    // cifrada do ponteiro `apikey/<id>/token`).
    ApiKeysModule,
    // Object storage S3-compatível com versionamento imutável peca/rev_N
    // (macro #11 "Fundação", subtarefa 5 — REQ-NF-004): rotas `storage/*`
    // registradas ANTES do CrudModule (mesma regra de `cofre`); o guard BASE
    // de rate-limit já cobre o prefixo `storage` (RATE_LIMIT_INFRA_PATHS).
    StorageModule,
    // Motor de geração (macro #11, subtarefa 1): adapters plugáveis + registry
    // dinâmico lido de provedores_modelos. NÃO expõe rotas próprias (sem
    // controller) — ordem aqui é irrelevante para o stack do Express.
    OrquestradorModule,
    // Máquina de estados §10/FR-01.4 + transições auditadas (macro #11,
    // "Painel de produção", subtarefas 1-2): `MaquinaFluxoService` valida como
    // função pura; `FluxoController` expõe POST /fluxo/peca/transicao e
    // POST /fluxo/brief/status (única via de mudança de status pelo painel,
    // com audit_log na mesma transação). Ordem IMPORTANTE: antes do
    // CrudModule para as rotas /fluxo/* vencerem o catch-all :slug/:resource.
    FluxoModule,
    // Gate humano de aprovação (macro #11, subtarefa 6 — UC-03): rotas
    // estáticas `aprovacao/aprovar|recusar|auto-publish` registradas ANTES do
    // CrudModule (mesma regra de `geracao`/`cofre`); importa AuthModule
    // (guards) e OrquestradorModule (EnfileiradorService da regeneração).
    AprovacaoModule,
    // CrudModule por último: rotas :resource não podem sombrear as
    // específicas (auth/usuarios/projetos/gerenteagentes/encomendas-registro/painel-portaria/ocorrencias).
    CrudModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    // Guard base de fila/storage/cofre (429 + Retry-After). DEPOIS do
    // ThrottlerGuard: o limite global folgado (1000/min) continua rede de
    // segurança; o base-guard só age nos prefixes RATE_LIMIT_INFRA_PATHS.
    { provide: APP_GUARD, useExisting: RateLimitBaseGuard },
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
  ],
})
export class AppModule {}
