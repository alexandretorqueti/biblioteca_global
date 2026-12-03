# Monitor — Registro de Soluções (catálogo de erros)

> **Status:** ✅ implementado e validado na task-p2-1180 (subtarefas 1–8,
> 2026-12-02). Schema/migration (st. 1), serviço do catálogo (st. 2), fluxo no
> consumidor (st. 3), prompt e contrato de saída (st. 4), rotas de leitura da
> API (st. 5), tela "Erros e Soluções do Monitor" (st. 6), exibição na tarefa
> + mensagem de resolução no chat (st. 7) e documentação viva + verificação
> ponta a ponta (st. 8). Ver §Validação para suíte, typecheck, build e smoke.

## Objetivo

Toda vez que o Monitor resolve um problema, ele deve registrar o erro e a
solução de forma **resumida e simplificada**, com data, agente, modelo e
data/hora de cada solução. Antes de analisar um novo problema, o Monitor deve
consultar o catálogo: se o erro já foi registrado e a solução registrada se
aplica, usar a solução existente e **vincular o registro à tarefa/subtarefa**
resolvida. A tarefa passa a exibir que o monitor resolveu o erro e qual
solução foi utilizada. Uma tela nova apresenta o histórico de erros e
soluções.

## Fluxo completo (bloqueio → catálogo → missão → veredito → registro → aplicação → telas)

```
TASK_BLOCKED (outbox)
   │
   ▼
MonitorResolutionConsumer
   ├─ 1. findActiveBlocker ──────────── bloqueio com resolved_at IS NULL
   │       (redelivery de bloqueio já resolvido → ignora; nada é registrado)
   ├─ 2. Consulta ao catálogo ───────── MonitorSolutionCatalog.lookupSimilar
   │       (categoria/termos = block_reason; assinatura exata primeiro,
   │        depois similaridade por categoria/texto, top 5, mais recentes)
   ├─ 3. Missão ─────────────────────── prompt `monitor.resolucao_bloqueio`
   │       com bloco de soluções conhecidas injetado (marcador
   │       {solucoes_conhecidas} ou apêndice "SOLUÇÕES CONHECIDAS"
   │       `id | erro | solução | resolucoes`); catálogo vazio/indisponível
   │       ⇒ "nenhuma solução conhecida" e a missão roda igual
   ├─ 4. Veredito ───────────────────── MonitorVerdictParser (tolerante):
   │       STATUS + headers novos ERRO_RESUMIDO / SOLUCAO_RESUMIDA /
   │       SOLUCAO_UTILIZADA_ID (ver §Contrato de saída)
   ├─ 5. Desbloqueio transacional ───── UPDATE bloqueios SET resolved_at = NOW()
   │       WHERE id = ? AND resolved_at IS NULL → TASK_UNBLOCKED
   │       (corrida benigna: 0 linhas afetadas ⇒ unblocked=false ⇒ nada registra)
   ├─ 6. Registro (só se RESOLVIDO e unblocked) ── persistResolution:
   │       registerResolution (upsert por assinatura SHA1 do erro normalizado;
   │       agente = agent_id da execução, modelo = result.model do attempt —
   │       nunca inventado; data/hora via NOW() do banco)
   │       → recordApplication (vínculo solution → task/subtask,
   │       used_existing=1 quando SOLUCAO_UTILIZADA_ID aponta linha existente)
   │       → tarefa_eventos `monitor_solution_recorded`
   │         {solutionId, usedExisting, signature}
   └─ 7. Notificação ────────────────── notifyResolution no chat da tarefa
           (🧩 "solução registrada no catálogo #N", deduplicada por marcador)
                                         │
                                         ▼
Telas:  Mapa de agentes mostra "Resolvido pelo Monitor" no detalhe da tarefa;
        tela "Erros e Soluções do Monitor" exibe catálogo + histórico;
        detalhe da solução mostra causa/correção e todas as aplicações.
```

Ordem da etapa 6 (importante): `registerResolution` roda sempre — se a
assinatura do erro já existe, incrementa `resolved_count` na linha existente
(sem criar duplicata); se `SOLUCAO_UTILIZADA_ID` do veredito apontar para uma
linha existente, o **vínculo da application segue o id do veredito** e
`used_existing=1` (ainda que a assinatura tenha resolvido para outra linha).
Quando o veredito não traz o header (ou o id não existe), a application é
vinculada à linha da assinatura com `used_existing=0`.

## Modelo de dados (duas tabelas)

O requisito pede (a) um catálogo de erros→soluções com recorrência e (b) o
registro **na** tarefa/subtarefa em que cada solução resolveu. São cardinalidades
diferentes: um catálogo pode ter N aplicações ao longo do tempo. Uma única
tabela obrigaria duplicar o texto da solução por tarefa (histórico) ou perder o
vínculo tarefa↔solução (catálogo). Separamos:

1. **`motor_error_solutions`** (catálogo, 1 linha por assinatura de erro)
2. **`motor_solution_applications`** (histórico, 1 linha por uso da solução)

### Migration `0014_motor_error_solutions.sql`

Idempotente de propósito (padrão `0013_motor_dlq_archive`): as duas pastas de
migrations compartilham `__drizzle_migrations` no banco do projeto (incidente
task-p2-989) e o bootstrap do motor-v3 aplica por hash — `CREATE TABLE IF NOT
EXISTS` permite rodar em qualquer ordem/repetidas vezes. A FK de
`motor_solution_applications` é declarada **inline** no `CREATE TABLE` (nunca
em `ALTER` separado) para que a segunda execução seja no-op completo.

### `motor_error_solutions`

| Coluna | Tipo | Papel |
| --- | --- | --- |
| `id` | bigint unsigned PK | identificador |
| `error_signature` | varchar(64), index | SHA1 do texto do erro normalizado — chave de dedupe/recorrência |
| `error_summary` | varchar(500) | resumo simplificado do erro |
| `solution_summary` | text | resumo simplificado da solução |
| `cause_detail` | text | causa raiz detalhada (opcional) |
| `correction_detail` | text | correção aplicada em detalhe (opcional) |
| `category` | varchar(80), index | classificação (ex.: model, git, db, queue, infra; na prática, o `block_reason` do bloqueio) |
| `resolved_by_agent` | varchar(100) | agente que resolveu |
| `resolved_by_model` | varchar(120) | modelo usado na resolução |
| `source_task_id` / `source_subtask_id` | varchar(80) / bigint | tarefa/subtarefa que originou o registro |
| `block_event_id` / `block_reason` | bigint / varchar(120) | bloqueio relacionado, se houver |
| `resolved_count` | int default 0 | nº de vezes que a solução resolveu (recorrência) |
| `first_seen_at` | timestamp | data da primeira ocorrência do erro |
| `last_resolved_at` | timestamp | data/hora da última solução aplicada |
| `created_at` / `updated_at` | timestamp | auditoria (`updated_at` com `ON UPDATE`) |

Índices: `signature_idx` (dedupe), `category_idx` (busca por tipo),
`last_resolved_idx` (ordenação da listagem).

### `motor_solution_applications`

| Coluna | Tipo | Papel |
| --- | --- | --- |
| `id` | bigint unsigned PK | identificador |
| `solution_id` | bigint unsigned, FK → `motor_error_solutions.id` (ON DELETE CASCADE) | solução usada |
| `task_id` / `subtask_id` | varchar(80) / bigint | tarefa/subtarefa onde a solução foi aplicada |
| `used_existing` | tinyint | 1 = reaproveitou solução já catalogada; 0 = solução recém-registrada |
| `agent_name` / `model` | varchar(100/120) | quem aplicou e com qual modelo |
| `applied_at` | timestamp | data/hora da aplicação |
| `note` | text | observação do registro (ex.: evidência, diff do teste) |

Índices: `solution_idx`, `task_idx`, `applied_idx`.

### Assinatura do erro (`normalizeErrorSignature`)

Normaliza antes do SHA1: minúsculas → UUIDs canônicos viram `<uuid>` →
caminhos POSIX/Windows viram `<path>` → timestamps ISO e relógio `hh:mm:ss`
viram `<ts>` → colapso de whitespace. A ordem é intencional: caminhos contêm
datas/horas que devem ser absorvidas pelo placeholder de caminho; se
timestamps viessem antes, o `<ts>` inserido quebraria o padrão de caminho.
Variantes do mesmo erro (ids/caminhos/horas diferentes) produzem a mesma
assinatura — validado no smoke (§Validação, cenário B).

## Identidade técnica

- Tabelas declaradas em `motor-v3/src/db/schema.ts` (`motorErrorSolutions`,
  `motorSolutionApplications`) e validadas no boot via `REQUIRED_COLUMNS` em
  `motor-v3/src/db/bootstrap.ts` (não entram em `CATALOG_TABLES` — ver
  comentário no arquivo).
- Serviço do catálogo: `motor-v3/src/monitor/MonitorSolutionCatalog.ts`
  (exportado pelo índice do pacote).
- Eventos: `tarefa_eventos` recebe `monitor_solution_recorded`; o chat da
  tarefa recebe a mensagem de resolução via `TaskChatHumanNotifier`.

## Contrato de saída do prompt (subtarefa 4)

- **Catálogo de prompts** (`src/prompts/prompt-catalog.ts`, chave
  `monitor.resolucao_bloqueio`): nova versão do texto com (a) seção "Soluções
  conhecidas (catálogo do Monitor)" explicando o bloco `{solucoes_conhecidas}`
  e determinando que o Monitor avalie as soluções registradas ANTES de propor
  correção, retornando `SOLUCAO_UTILIZADA_ID` com o id quando reaproveitar uma;
  (b) headers obrigatórios `ERRO_RESUMIDO` e `SOLUCAO_RESUMIDA` no veredito
  final (linguagem simples, máx. ~200 caracteres cada, causa/correção, sem
  segredos e sem logs brutos); (c) `SOLUCAO_UTILIZADA_ID: <id numerico> ou
  NENHUMA`. O marcador entra na lista `markers` da entrada (12 marcadores); o
  seed (`seed-prompts.ts`) é derivado do catálogo e reflete a mudança sem
  edição.
- **Publicação da nova versão**: `sincronizarCatalogoPrompts()`
  (`api/gerenteagentes.service.ts`) compara `prompts_agentes.conteudo` com o
  texto do catálogo e, na divergência, insere NOVA linha em `prompts_versoes`
  (versão MAX+1, validada por `validatePromptTemplate`) e só então troca
  `versao_ativa_id` — versões antigas preservadas, ativa atual não quebrada
  até o deploy aplicar o código novo (padrão ManagedPromptResolver: fonte de
  verdade = tabela; auditoria de uso = `prompts_execucoes`, já gravada pelo
  `MonitorPromptResolver`). A entrada NÃO ganhou `contractKey` para não exigir
  `**CONTRATOSAIDA**` (o resolver do Monitor não o substitui).
- **Contrato registrado** (`src/prompts/output-contract-catalog.ts`): novo
  registro `monitor.veredito_resolucao` documentando o veredito em texto
  (11 headers lógicos, aceita CORRECAO/VALIDACAO sem acento).

Headers novos no veredito (parseado por `MonitorVerdictParser`, tolerante como
os demais — ausentes nunca invalidam o veredito):

| Header | Obrigatório no prompt? | Limite do parser | Fallback quando ausente |
| --- | --- | --- | --- |
| `ERRO_RESUMIDO` | sim | ≤500 chars | truncagem de `CAUSA` |
| `SOLUCAO_RESUMIDA` | sim | ≤1000 chars | truncagem de `CORREÇÃO` |
| `SOLUCAO_UTILIZADA_ID` | sim (`NENHUMA` quando não reaproveitou) | inteiro > 0 | `null` ⇒ `used_existing=0` |

- **Resolver** (`motor-v3/src/monitor/MonitorPromptResolver.ts`):
  `MonitorPromptMarkers.solucoesConhecidas?: string`. Informado ⇒ o resolver
  sempre substitui `{solucoes_conhecidas}` (vazio/branco ⇒
  `(nenhuma solucao registrada)`); omitido ⇒ o marcador sobrevive para a
  injeção pós-resolução do `MonitorResolutionConsumer`
  (`renderKnownSolutions`, subtarefa 3) — retrocompatível com templates ativos
  antigos que não trazem o marcador.

## Rotas da API (subtarefas 1 e 5)

Controller `gerenteagentes` (`projects/gerenteagentes/api/`); todas de
**somente leitura**; autenticação `@Roles('admin', 'gerente', 'operador')`.
Nenhum endpoint usa `SELECT *` nas rotas novas — as consultas listam colunas
explicitamente (constante `SOLUCOES_COLUNAS`) para não expor campos novos ou
sensíveis por acidente.

| Rota | Parâmetros | Comportamento |
| --- | --- | --- |
| `GET /gerenteagentes/motor-v3/solucoes` | `q` (LIKE em `error_summary`/`solution_summary`, curingas escapados), `agent`, `model` (iguais exatos), `de`/`ate` (`YYYY-MM-DD`, dia civil UTC sobre `COALESCE(last_resolved_at, created_at)`), `page` (≥1), `pageSize` (1–100, default 20) | Lista paginada do catálogo, `last_resolved_at DESC, id DESC`. Valida tamanho dos textos (q≤300, agent≤100, model≤120), formato/calendário real das datas e `de ≤ ate` (senão 400). Resposta `{items, total, page, pageSize}` |
| `GET /gerenteagentes/motor-v3/solucoes/:id` | `id` inteiro > 0 (`ParseIntPipe`) | `{item, applications}` — detalhe + histórico de aplicações (`applied_at DESC`, máx. 200). Inexistente ⇒ 404 |
| `GET /gerenteagentes/motor-v3/tarefas/:taskId/solucoes` | `taskId` `[A-Za-z0-9_.-]{1,80}` (external_id ou id numérico) | Aplicações da tarefa **ou das subtarefas dela** (`app.task_id = ?` OR `app.subtask_id IN (SELECT id FROM subtarefas WHERE tarefa_id = ?)`), JOIN com o resumo erro→solução. Tarefa sem registros ⇒ lista vazia (não é erro) |
| `GET /gerenteagentes/motor-v3/tabelas/errorSolutions` / `…/solutionApplications` | — | whitelist genérica `listarTabelaMotorV3` (subtarefa 1), `ORDER BY id DESC LIMIT 200` — inspeção operacional |

## Telas (subtarefas 6 e 7)

- **Erros e Soluções do Monitor** (`screens/MonitorSolucoesScreen.tsx`,
  componentId `gerenteagentes-monitor-solucoes`): item de menu `motor-v3 →
  Erros e Soluções do Monitor` (path `motor-v3/solucoes`, ícone `healing`,
  registrado em `config.ts` e `screens/registry.ts`). Consome
  `GET /gerenteagentes/motor-v3/solucoes` (filtros q/agent/model/de/ate +
  paginação server-side) e `GET .../solucoes/:id` para o painel de detalhe com
  cause/correction e histórico de aplicações; links abrem o Mapa de agentes
  via evento `bg:navigate`. Testes:
  `screens/__tests__/MonitorSolucoesScreen.test.tsx` + registro em
  `apps/web/src/project/registry/__tests__/customScreens.test.tsx`.
- **Mapa de agentes** (`screens/OperationMapScreen.tsx`, subtarefa 7): seção
  "Resolvido pelo Monitor" no detalhe da tarefa, alimentada por
  `GET /gerenteagentes/motor-v3/tarefas/:id/solucoes` (`refreshSelected`).
  Sem registro ⇒ seção não aparece; falha de rede ⇒ seção some silenciosa
  (não contamina o erro geral do painel). Cada linha mostra catálogo #id,
  categoria, resumo da solução, erro, subtarefa, agente/modelo, data/hora e
  chip de reuso ("já resolvia este problema N vezes") quando
  `used_existing=1`. Aceita snake_case (SQL direto) com fallback camelCase.
  Testes: `screens/__tests__/OperationMapScreen.solucoes.test.tsx`.
- **Chat da tarefa** (`HumanNotifier.notifyResolution`, subtarefa 7): linha
  curta "🧩 Monitor: solução registrada no catálogo #N" com resumo do erro,
  resumo da solução, aviso de reaproveitamento e âncora para a tela Erros e
  Soluções. `ConsoleHumanNotifier` tem a mesma interface (log-only).

## Política de idempotência e best-effort

**Idempotência (nada duplica):**

1. **Redelivery de `TASK_BLOCKED`** → para na guarda do bloqueio ativo:
   `findActiveBlocker` exige `resolved_at IS NULL` e o desbloqueio é
   `UPDATE ... WHERE id = ? AND resolved_at IS NULL`. Corrida benigna
   (`unblocked=false`) **não registra nada** — nem catálogo, nem application,
   nem chat.
2. **Catálogo** → upsert por `error_signature` (SHA1 do texto normalizado): a
   mesma assinatura nunca cria segunda linha; incrementa `resolved_count` e
   move `last_resolved_at`.
3. **Mensagem de chat** → marcador estável embutido no texto
   `[motor-v3:monitor-resolved:block:<blockId>:sol:<solutionId>]` (sem
   blockId válido: digest SHA256 de `taskId|solutionId`) com deduplicação no
   banco (INSERT ... WHERE NOT EXISTS); mensagem já existente não gera erro.
   (`monitorResolutionMarker`, exportado para testes.)

**Best-effort (registro jamais trava desbloqueio):**

- Nenhum método de `MonitorSolutionCatalog` lança: falha de
  registro/consulta/aplicação vira `console.warn` + retorno `null`/`false`.
- Catálogo indisponível na consulta prévia ⇒ missão segue com
  "nenhuma solução conhecida".
- `persistResolution` inteira em try/catch no consumidor: qualquer exceção
  (inclusive forçada no catálogo) é logada e não atrasa/impede
  `TASK_UNBLOCKED` (mesma política do `safeRecord`).
- `notifyResolution` é opcional na interface e embrulhada em try/catch —
  ausente ou falha, o registro bem-sucedido continua válido.
- Na UI: falha de rede das chamadas de solução esvazia a seção em vez de
  exibir erro geral.

## Validação (subtarefa 8 — 2026-12-02)

Comandos executados no worktree `task-p2-1180/1731/a1` (branch
`motor-v3-work/subtask-task-p2-1180-1731-a1`), com `MOTOR_MYSQL_*` apontando para o MySQL
real do motor (`projeto_640` @ `host.docker.internal:3308`):

| Verificação | Comando | Resultado |
| --- | --- | --- |
| Suíte motor-v3 completa | `npm --prefix motor-v3 test` (cwd `projects/gerenteagentes`) | ✅ **181 arquivos / 1626 testes passando** (exit 0). Inclui a exceção conhecida `test/deploy-batch-select-mysql-regression.test.ts` (4 testes), que **passou** com as credenciais reais fornecidas |
| Typecheck do projeto+api+motor | `npm run typecheck` (raiz) + `npm --prefix motor-v3 run typecheck` | ✅ `project-gerenteagentes` e `motor-v3` sem erros. ⚠️ Root falha apenas em `apps/api` → 22 erros **pré-existentes** em `src/modules/vitrine-publica/*` (task-p16-1158, anterior a esta tarefa; nenhum arquivo tocado por task-p2-1180 aparece na lista; zero erros em gerenteagentes) |
| Build web | `npm run build` (cwd `apps/web`, vite) | ✅ exit 0 (só warning pré-existente de chunk >500 kB) |
| Testes da tela nova e do Mapa | dentro da suíte/`apps/web` | ✅ `MonitorSolucoesScreen.test.tsx`, `OperationMapScreen.solucoes.test.tsx`, `customScreens.test.tsx`, specs da st. 5, `monitor-solution-integration`, `monitor-solution-catalog`, `monitor-prompt-resolver`, `human-notifier` |

### Smoke ponta a ponta (MySQL real, código real)

Script temporário (removido após a execução) importou
`MonitorSolutionCatalog` e `GerenteAgentesService` reais (bundle esbuild com
`experimentalDecorators`, pool drizzle/mysql2 sobre `projeto_640`; tabelas já
criadas pela migration 0014 — 18 + 9 colunas conferidas). Dados de smoke
isolados por `category='smoke-p2-1180'`/`task_id='SMOKE-1180-*'` e **eliminados
ao final** (resíduo 0). Resultado: **PASS**.

**Cenário A — erro novo (cria catálogo):**

- `registerResolution` → `{created: true, resolved_count: 1, solution_id: 1,
  signature: 417b131a…}` (1 linha em `motor_error_solutions`).
- `recordApplication(used_existing=0, task_id='SMOKE-1180-A')` → ok.

**Cenário B — erro repetido (usou solução existente):**

- Variante do mesmo erro (uuids/caminhos/timestamps diferentes) →
  `normalizeErrorSignature` produziu a **mesma assinatura** (`iguais: true`).
- `registerResolution` → `{created: false, solution_id: 1 (mesma linha),
  resolved_count: 2}`; contagem de linhas para a assinatura = **1** (sem
  duplicata).
- Simulação do veredito com `SOLUCAO_UTILIZADA_ID=1`: `solutionExists` ok →
  `recordApplication(used_existing=1, task_id='SMOKE-1180-B')`.
- `lookupSimilar({category, termos})` (consulta prévia à missão) encontrou a
  solução catalogada.

**Conferência pela API (métodos reais do service):**

- `listarSolucoesMotor({q})` → `total: 1`, item com `resolved_count: 2` e
  `last_resolved_at` preenchido ✅
- `detalharSolucaoMotor(1)` → 2 applications, ordem DESC
  (`[used_existing=1 → SMOKE-1180-B, used_existing=0 → SMOKE-1180-A]`) ✅
- `listarSolucoesDaTarefa('SMOKE-1180-A')` → 1 item, `used_existing=0`,
  `resolved_count=2` (é o que a seção "Resolvido pelo Monitor" exibe) ✅
- `listarSolucoesDaTarefa('SMOKE-1180-B')` → 1 item, `used_existing=1`
  (chip de reuso) ✅
- `listarTabelaMotorV3('errorSolutions')` (whitelist da st. 1) → contém o
  registro ✅
- Cleanup: 2 applications + 1 solução removidas; **resíduo zero** ✅

## Pendências / próximos passos

- [x] Serviço/prompt do Monitor para gravar catálogo e aplicações (st. 2:
  `MonitorSolutionCatalog`; st. 3: integração no consumidor).
- [x] Consulta ao catálogo no início da análise de bloqueio (injeção
  `{solucoes_conhecidas}` na missão).
- [x] Exibir na tarefa/subtarefa a solução utilizada (st. 7: seção no Mapa de
  agentes + mensagem de resolução no chat).
- [x] Tela de registro de erros e soluções (st. 6).
- [x] Versão do prompt ativo `monitor.resolucao_bloqueio` com marcador e
  headers novos no contrato (st. 4) — publicação automática na ativação via
  `sincronizarCatalogoPrompts` no próximo deploy.
- [ ] Refinamento da normalização (casos com variáveis de ambiente numeradas,
  stack traces muito longos) e papel do LLM na sumarização além dos headers —
  assinatura atual cobre variantes com uuid/path/timestamp (validado no smoke).
- [ ] Entrega real de Telegram no `HumanNotifier` (continua console/chat —
  lacuna anterior, mesma do MonitorBridge).
- [ ] Deploy: aplicar a migration 0014 no banco de produção e deixar o
  `sincronizarCatalogoPrompts` publicar a nova versão ativa do prompt (ambos
  automáticos no boot do motor novo).

## Referências cruzadas

- `docs/MONITOR-RESOLVEDOR-DE-BLOQUEIOS.md` — especificação do fluxo de
  resolução de bloqueios que este catálogo complementa (workspace do
  GerenteAgentes).
- `docs/POSTDEPLOY-VERIFIER.md` — padrão pós-deploy relacionado.
- `docs/TAXONOMIA-ERROS-MOTOR.md` — categorias de erro (`infra`, `capacity`,
  `work`) usadas mentalmente como `category` do catálogo.
- Testes: `motor-v3/test/monitor-solution-catalog.test.ts`,
  `monitor-solution-integration.test.ts`, `monitor-prompt-resolver.test.ts`,
  `human-notifier.test.ts`; `api/__tests__/gerenteagentes.{controller,service}.solucoes-catalogo.spec.ts`;
  `screens/__tests__/MonitorSolucoesScreen.test.tsx`,
  `OperationMapScreen.solucoes.test.tsx`.
