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

## Pendências (fora do escopo desta subtarefa)

- [ ] Serviço/prompt do Monitor para gravar catálogo e aplicações (subtarefa seguinte).
- [ ] Consulta ao catálogo no início da análise de bloqueio (gancho no fluxo do Monitor).
- [ ] Exibir na tarefa/subtarefa a solução utilizada.
- [ ] Tela de registro de erros e soluções.
- [ ] Decidir política de normalização do texto para `error_signature` (casefold? remoção de ids/paths? papel do LLM na sumarização).
