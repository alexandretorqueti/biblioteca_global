# Monitor — Registro de Soluções (catálogo de erros)

> Esqueleto criado pela subtarefa 1 da task-p2-1180 ("Funcionalidade de
> documentação de soluções"). Schema e migration já implementados aqui; os
> fluxos de escrita (Monitor) e leitura (tela) pertencem às subtarefas
> seguintes e estão apontados como pendências.

## Objetivo

Toda vez que o Monitor resolve um problema, ele deve registrar o erro e a
solução de forma **resumida e simplificada**, com data, agente, modelo e
data/hora de cada solução. Antes de analisar um novo problema, o Monitor deve
consultar o catálogo: se o erro já foi registrado e a solução registrada se
aplica, usar a solução existente e **vincular o registro à tarefa/subtarefa**
resolvida. A tarefa passa a exibir que o monitor resolveu o erro e qual
solução foi utilizada.

## Por que duas tabelas

O requisito pede (a) um catálogo de erros→soluções com recorrência e (b) o
registro **na** tarefa/subtarefa em que cada solução resolveu. São cardinalidades
diferentes: um catálogo pode ter N aplicações ao longo do tempo. Uma única
tabela obrigaria duplicar o texto da solução por tarefa (histórico) ou perder o
vínculo tarefa↔solução (catálogo). Separamos:

1. **`motor_error_solutions`** (catálogo, 1 linha por assinatura de erro)
2. **`motor_solution_applications`** (histórico, 1 linha por uso da solução)

## Schema (migration `0014_motor_error_solutions.sql`)

### `motor_error_solutions`

| Coluna | Tipo | Papel |
| --- | --- | --- |
| `id` | bigint unsigned PK | identificador |
| `error_signature` | varchar(64), index | SHA1 do texto do erro normalizado — chave de dedupe/recorrência |
| `error_summary` | varchar(500) | resumo simplificado do erro |
| `solution_summary` | text | resumo simplificado da solução |
| `cause_detail` | text | causa raiz detalhada (opcional) |
| `correction_detail` | text | correção aplicada em detalhe (opcional) |
| `category` | varchar(80), index | classificação (ex.: model, git, db, queue, infra) |
| `resolved_by_agent` | varchar(100) | agente que resolveu |
| `resolved_by_model` | varchar(120) | modelo usado na resolução |
| `source_task_id` / `source_subtask_id` | varchar(80) / bigint | tarefa/subtarefa que originou o registro |
| `block_event_id` / `block_reason` | bigint / varchar(120) | bloqueio relacionado, se houver |
| `resolved_count` | int default 0 | nº de vezes que a solução resolveu (recorrência) |
| `first_seen_at` | timestamp | data da primeira ocorrência do erro |
| `last_resolved_at` | timestamp | data/hora da última solução aplicada |
| `created_at` / `updated_at` | timestamp | auditoria |

### `motor_solution_applications`

| Coluna | Tipo | Papel |
| --- | --- | --- |
| `id` | bigint unsigned PK | identificador |
| `solution_id` | bigint unsigned, FK → `motor_error_solutions.id` (cascade) | solução usada |
| `task_id` / `subtask_id` | varchar(80) / bigint | tarefa/subtarefa onde a solução foi aplicada |
| `used_existing` | tinyint | 1 = reaproveitou solução já catalogada; 0 = solução recém-registrada |
| `agent_name` / `model` | varchar(100/120) | quem aplicou e com qual modelo |
| `applied_at` | timestamp | data/hora da aplicação |
| `note` | text | observação do registro (ex.: evidência, diff do teste) |

## Fluxo esperado (a implementar nas subtarefas seguintes)

1. **Resolução** → Monitor normaliza o texto do erro, calcula SHA1 (`error_signature`) e faz upsert no catálogo: nova linha (`resolved_count=1`, `last_resolved_at=now()`) ou incremento de recorrência da existente.
2. **Consulta prévia** → ao analisar um problema, o Monitor busca por assinatura (e por categoria/texto) e avalia se a solução registrada é pertinente antes de agir.
3. **Aplicação** → cada uso (novo ou reaproveitado) insere `motor_solution_applications` com `used_existing` e vincula task/subtask; a tarefa passa a mostrar "resolvido pelo monitor com solução #N".
4. **Tela** → nova tela com o registro dos erros e soluções (catálogo + histórico de aplicações), consumindo `GET /api/gerenteagentes/motor-v3/tabelas/errorSolutions` e `.../solutionApplications` (whitelist já registrada no serviço).

## Identidade técnica

- Migration idempotente no padrão da `0013_motor_dlq_archive.sql` (bootstrap aplica por hash; `CREATE TABLE IF NOT EXISTS`; FK inline para reexecução ser no-op).
- Tabelas declaradas em `motor-v3/src/db/schema.ts` (`motorErrorSolutions`, `motorSolutionApplications`) e validadas no boot via `REQUIRED_COLUMNS` em `motor-v3/src/db/bootstrap.ts` (não entram em `CATALOG_TABLES` — ver comentário no arquivo).
- Endpoints de leitura já expostos: `listarTabelaMotorV3` (`projects/gerenteagentes/api/gerenteagentes.service.ts`).

## Fluxo no Monitor (subtarefa 3 — task-p2-1180, implementado)

- **Veredito** (`MonitorVerdictParser.ts`): headers opcionais `ERRO_RESUMIDO`,
  `SOLUCAO_RESUMIDA` e `SOLUCAO_UTILIZADA_ID` (tolerantes como os demais).
  Ausentes, os resumos caem na truncagem de `CAUSA`/`CORREÇÃO` (≤500/≤1000
  chars) e `used_existing=false`.
- **Missão** (`MonitorResolutionConsumer.ts`): antes de executar, consulta
  `MonitorSolutionCatalog.lookupSimilar` (categoria/termos = `block_reason` do
  bloqueio) e injeta as soluções conhecidas no prompt — substitui o marcador
  `{solucoes_conhecidas}` quando o template ativo o traz; sem marcador, o bloco
  "SOLUÇÕES CONHECIDAS" (linha `id | erro | solução | resolucoes`) é acrescentado
  ao final. Catálogo indisponível = "nenhuma solução conhecida" (a missão roda
  igual).
- **Resolução** (`STATUS=RESOLVIDO` e desbloqueio efetivo `unblocked=true`):
  `registerResolution` (upsert por assinatura SHA1; data/hora via `NOW()`,
  agente = `agent_id` da execução, modelo = `result.model` do attempt, nunca
  inventado) → `recordApplication` vinculando `solution_id → task/subtask`
  (`used_existing=1` quando `SOLUCAO_UTILIZADA_ID` aponta para linha existente)
  → evento `tarefa_eventos` `monitor_solution_recorded` com payload
  `{solutionId, usedExisting, signature}`.
- **Idempotência**: redelivery do mesmo bloqueio para na guarda `resolved_at`
  (`findActiveBlocker`/`UPDATE ... WHERE resolved_at IS NULL`), sem duplicar
  application nem `resolved_count`; corrida benigna (`unblocked=false`) não
  registra nada.
- **Best-effort**: qualquer falha no catálogo é logada e jamais impede/atrasa
  `TASK_UNBLOCKED` (mesma política do `safeRecord`).
- **Testes**: `motor-v3/test/monitor-solution-integration.test.ts` (catálogo em
  memória: criação, recorrência sem segunda linha, redelivery, exceção forçada,
  injeção no prompt, `used_existing`).

## Pendências (fora do escopo desta subtarefa)

- [x] Serviço/prompt do Monitor para gravar catálogo e aplicações (subtarefa 2:
  `MonitorSolutionCatalog`; subtarefa 3: integração no consumidor).
- [x] Consulta ao catálogo no início da análise de bloqueio (gancho no fluxo do
  Monitor — injeção `{solucoes_conhecidas}` na missão).
- [ ] Exibir na tarefa/subtarefa a solução utilizada (consumir
  `monitor_solution_recorded`/`motor_solution_applications` na UI da tarefa).
- [x] Tela de registro de erros e soluções (subtarefa 6 — task-p2-1180:
  `screens/MonitorSolucoesScreen.tsx`, componentId
  `gerenteagentes-monitor-solucoes`, menu `motor-v3/solucoes`; consome
  `GET /gerenteagentes/motor-v3/solucoes` (filtros q/agent/model/de/ate +
  paginação server-side) e `GET .../solucoes/:id` para o painel de detalhe
  com cause/correction e histórico de aplicações; links abrem o Mapa de
  agentes via evento `bg:navigate`).
- [ ] Decidir política de normalização do texto para `error_signature` (casefold? remoção de ids/paths? papel do LLM na sumarização). Implementado em `normalizeErrorSignature` (subtarefa 2); refinamentos e papel do LLM seguem abertos.
- [x] Versão do prompt ativo `monitor.resolucao_bloqueio` com o marcador
  `{solucoes_conhecidas}` e os headers `ERRO_RESUMIDO`/`SOLUCAO_RESUMIDA`/`SOLUCAO_UTILIZADA_ID` no contrato de veredito (subtarefa 4 — implementado; ver abaixo).

## Prompt e contrato de saída (subtarefa 4 — task-p2-1180, implementado)

- **Catálogo** (`src/prompts/prompt-catalog.ts`, chave `monitor.resolucao_bloqueio`):
  nova versão do texto com (a) seção “Soluções conhecidas (catálogo do Monitor)”
  explicando o bloco `{solucoes_conhecidas}` e determinando que o Monitor
  avalie as soluções registradas ANTES de propor correção, retornando
  `SOLUCAO_UTILIZADA_ID` com o id quando reaproveitar uma; (b) headers
  obrigatórios `ERRO_RESUMIDO` e `SOLUCAO_RESUMIDA` no veredito final
  (linguagem simples, máx. ~200 caracteres cada, causa/correção, sem segredos
  e sem logs brutos); (c) `SOLUCAO_UTILIZADA_ID: <id numerico> ou NENHUMA`.
  O marcador entra na lista `markers` da entrada (12 marcadores); o seed
  (`seed-prompts.ts`) é derivado do catálogo e reflete a mudança sem edição.
- **Publicação da nova versão**: `sincronizarCatalogoPrompts()`
  (`api/gerenteagentes.service.ts`) compara `prompts_agentes.conteudo` com o
  texto do catálogo e, na divergência, insere NOVA linha em `prompts_versoes`
  (versão MAX+1, validada por `validatePromptTemplate`) e só então troca
  `versao_ativa_id` — versões antigas preservadas, ativa atual não quebrada
  até o deploy aplicar o código novo (padrão ManagedPromptResolver: fonte de
  verdade = tabela; auditoria de uso = `prompts_execucoes`, já gravada pelo
  `MonitorPromptResolver`). A entrada NÃO ganhou `contractKey` para não exigir
  `**CONTRATOSAIDA**` (o resolver do Monitor não o substitui).
- **Contrato de saída** (`src/prompts/output-contract-catalog.ts`): novo
  registro `monitor.veredito_resolucao` documentando o veredito em texto
  (11 headers lógicos, aceita CORRECAO/VALIDACAO sem acento) com os 3 novos
  headers e seus limites (ERRO_RESUMIDO ≤500 no parser, alvo ~200; 
  SOLUCAO_RESUMIDA ≤1000, alvo ~200; SOLUCAO_UTILIZADA_ID inteiro>0 ou NENHUMA).
- **Resolver** (`motor-v3/src/monitor/MonitorPromptResolver.ts`):
  `MonitorPromptMarkers.solucoesConhecidas?: string`. Informado ⇒ o resolver
  sempre substitui `{solucoes_conhecidas}` (vazio/branco ⇒
  `(nenhuma solucao registrada)`); omitido ⇒ o marcador sobrevive para a
  injeção pós-resolução do `MonitorResolutionConsumer`
  (`renderKnownSolutions`, subtarefa 3) — retrocompatível com templates ativos
  antigos que não trazem o marcador.
- **Testes**: `motor-v3/test/monitor-prompt-resolver.test.ts` (resolve+render
  com bloco preenchido sem marcadores sobrando, placeholder no vazio,
  preservação do marcador quando o campo é omitido, template antigo intacto);
  suíte do monitor 59/59; catálogo verificado contra
  `validatePromptTemplate` (publicação garantida no sync).
