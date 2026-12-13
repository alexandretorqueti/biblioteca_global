# Governança de comandos e observabilidade operacional

**Decisão registrada:** 20/09/2026  
**Estado:** em implementação — Fase 1 iniciada  
**Escopo inicial:** `TASK_RESUME_REQUESTED`

## Decisão

Todo comando recebido pelo Motor deve produzir uma trilha persistida e
consultável. Essa trilha precisa informar qual política foi avaliada, a decisão
tomada, a action selecionada (quando houver), cada primitive executada e seu
resultado. Uma rejeição também é uma decisão e deve ficar registrada.

Comandos não são eventos classificados pelo `EventClassifier`. Eles são uma
categoria própria: mensagens de intenção recebidas pela API, outbox ou fila. O
catálogo de eventos permanece destinado a resultados e ocorrências detectadas
automaticamente.

## Fluxo-alvo

```text
QueueMessage
  -> motor_commands
  -> motor_command_policies (em ordem de prioridade)
  -> guardas tipadas e claim transacional
  -> motor_actions / ActionExecutor
  -> motor_operation_log (linha para cada etapa)
```

Para `TASK_RESUME_REQUESTED`, o contrato inicial será:

```text
C03_TASK_RESUME_REQUESTED
  -> P03_RESUME_IF_ELIGIBLE
  -> A21_RESUME_TASK_ANALYSIS
  -> claim_analysis_atomic
  -> emit_analysis_selected
  -> start_analyst
```

`claim_analysis_atomic` é uma primitive protegida: sua transação e suas
invariantes permanecem em código. Configurar uma política nunca poderá burlar
pausa, bloqueio, término, plano já criado ou concorrência de análise.

## Schema necessário

```sql
CREATE TABLE motor_commands (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(100) NOT NULL UNIQUE,
  message_type VARCHAR(200) NOT NULL UNIQUE,
  name VARCHAR(255) NOT NULL,
  scope ENUM('global','projeto','tarefa','subtarefa') NOT NULL DEFAULT 'tarefa',
  handler_code VARCHAR(100) NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE motor_command_policies (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  command_id INT UNSIGNED NOT NULL,
  code VARCHAR(100) NOT NULL UNIQUE,
  name VARCHAR(255) NOT NULL,
  priority INT NOT NULL DEFAULT 100,
  conditions_json JSON NOT NULL,
  action_id INT NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_command_policy_command FOREIGN KEY (command_id)
    REFERENCES motor_commands(id) ON DELETE CASCADE,
  CONSTRAINT fk_command_policy_action FOREIGN KEY (action_id)
    REFERENCES motor_actions(id) ON DELETE RESTRICT,
  INDEX idx_command_policy_lookup (command_id, active, priority)
);

CREATE TABLE motor_operation_log (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  operation_id CHAR(36) NOT NULL,
  sequence INT UNSIGNED NOT NULL,
  phase ENUM('received','decision','action','primitive','completed','failed','rejected') NOT NULL,
  outcome ENUM('pending','executed','skipped','rejected','succeeded','failed') NOT NULL,
  message_id VARCHAR(200) NOT NULL,
  message_type VARCHAR(200) NOT NULL,
  correlation_id VARCHAR(200) NULL,
  causation_id VARCHAR(200) NULL,
  tarefa_id VARCHAR(100) NULL,
  subtarefa_id INT NULL,
  command_code VARCHAR(100) NULL,
  policy_code VARCHAR(100) NULL,
  policy_version INT UNSIGNED NULL,
  action_code VARCHAR(100) NULL,
  action_snapshot_json JSON NULL,
  primitive_code VARCHAR(100) NULL,
  input_json JSON NULL,
  result_json JSON NULL,
  reason_code VARCHAR(100) NULL,
  duration_ms INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_operation_sequence (operation_id, sequence),
  INDEX idx_operation_message (message_id),
  INDEX idx_operation_task_time (tarefa_id, created_at),
  INDEX idx_operation_correlation (correlation_id)
);
```

`conditions_json` aceita somente predicados tipados e permitidos pelo código;
não aceita SQL. O schema inicial de retomada é:

```json
{
  "all": [
    "task_not_paused",
    "task_not_terminal",
    "task_not_blocked",
    "task_has_no_subtasks",
    "analysis_not_claimed"
  ]
}
```

## Etapas de desenvolvimento

| Fase | Entrega | Estado |
|---|---|---|
| 1 | Documento de decisão, schema e plano | Concluída |
| 2 | Migration e seeds de comando/política/action | Concluída no código; pendente aplicar a migration |
| 3 | Resolvedor de política e gravador append-only de operações | Concluída em módulos isolados; pendente integração |
| 4 | Primitives de ciclo de vida e integração de `TASK_RESUME_REQUESTED` | Concluída |
| 5 | API/timeline operacional e testes de concorrência, rejeição e auditoria | Em andamento |
| 6 | Migrar os demais comandos (`pause`, `cancel`, `enqueue`, `pump`) | Pendente |

## Progresso registrado

### 20/09/2026 — Fase 1

- Confirmado que o fluxo atual de retomada usa regras diretas no
  `TaskCoordinator`; não consulta `motor_actions`.
- Confirmado que existe `motor_event_log`, mas o sink atual do `EventLogger`
  persiste apenas em memória/stdout; a escrita em banco ainda é futura.
- Definido o modelo de catálogo de comandos, políticas tipadas e trilha
  operacional imutável acima.

### 20/09/2026 — Fases 2 e 3

- Criada a migration canônica
  `migrations/0054_motor_command_governance.sql`. Ela cria `motor_commands`,
  `motor_command_policies` e `motor_operation_log`, e registra o primeiro
  conjunto `C03_TASK_RESUME_REQUESTED` -> `P03_RESUME_IF_ELIGIBLE` ->
  `A21_RESUME_TASK_ANALYSIS`.
- Criado `CommandPolicyResolver`: avalia apenas condições fechadas/validadas e
  produz decisão explícita com `reasonCode` auditável quando rejeita.
- Criado `MySqlOperationLogger`: grava uma timeline append-only em
  `motor_operation_log`.
- Testes unitários do resolvedor: 7 aprovados. Typecheck do Motor v3 aprovado.

### Limite atual conhecido

- A migration criada ainda precisa entrar no fluxo de aplicação de migrations
  do repositório/deploy antes de existir no banco de produção.
- O `TaskCoordinator` agora consulta o comando por `message_type`, avalia
  `P03_RESUME_IF_ELIGIBLE`, seleciona `A21_RESUME_TASK_ANALYSIS` e registra as
  primitives `claim_analysis_atomic`, `emit_analysis_selected` e
  `start_analyst`. A execução preserva o claim transacional existente.
- A API expõe `GET /gerenteagentes/tarefas/:id/operacoes-motor`; a aba **Logs**
  do Mapa de agentes mostra a timeline de comando, política, action, primitive
  e resultado.
- A migration `0054_motor_command_governance.sql` foi registrada no journal do
  GerenteAgentes; falta aplicá-la no deploy e completar testes contra MySQL real
  para a timeline.

### Próximo trabalho

### 20/09/2026 — início da execução event-driven

- Criado `DevelopmentExecutionConsumer` para consumir a mensagem durável
  `TASK_READY_FOR_PROGRAMMING`.
- Criado `MySqlDevelopmentExecutionRepository`: seleciona a primeira
  subtarefa elegível respeitando ordem, dependências, bloqueios e subtarefas
  ativas; altera `pending` para `running` com claim condicional.
- O claim e a gravação de `SUBTASK_EXECUTION_REQUESTED` no `motor_outbox`
  acontecem na mesma transação, evitando subtarefa `running` sem mensagem
  durável correspondente.
- Criada uma porta durável explícita no `TaskCoordinator` para gravar
  `TASK_READY_FOR_PROGRAMMING` no `motor_outbox`. A publicação não depende do
  `MessageBus`, pois ele captura falhas de handlers; erro de outbox agora é
  propagado ao consumidor RabbitMQ e permite retry.
- Registrada a operação no `motor_operation_log`, incluindo recebimento,
  `claim_subtask_atomic`, resultado e o identificador da próxima mensagem.
- Testes do novo consumidor e do fluxo completo adicionados; suíte do Motor v3
  com 140 testes aprovados e typecheck aprovado.

### 20/09/2026 — consumidor do programador

- Criado `SubtaskExecutionConsumer` para consumir
  `SUBTASK_EXECUTION_REQUESTED`.
- O consumidor recarrega do banco tarefa, subtarefa, projeto, agente e comandos
  de build/teste; mensagens sem subtarefa `running` são ignoradas de forma
  idempotente.
- Criado `GitWorktreePreparer`: gera um worktree isolado sem trocar o checkout
  da branch base e persiste caminho, branch e commit-base na subtarefa.
- Criado `WorkerConsoleAdapter` para compatibilizar o contrato tipado do Console
  usado pelo analista com as primitivas legadas do `WorkerLauncher`.
- O `WorkerLauncher` agora recebe os comandos de build/teste configurados no
  projeto; corrigida também a contagem dupla de tentativas em exceções.
- Ao terminar, status e próxima mensagem são gravados na mesma transação:
  `delivered + SUBTASK_EXECUTION_COMPLETED` ou
  `failed + SUBTASK_EXECUTION_FAILED`.
- A timeline registra recebimento, preparação do worktree, execução do
  programador e mensagem resultante.

### 20/09/2026 — verificação, integração e conclusão

- `SUBTASK_EXECUTION_COMPLETED` agora altera `delivered -> verifying` e publica
  `SUBTASK_VERIFICATION_REQUESTED` na mesma transação.
- O consumidor de verificação executa novamente os comandos configurados de
  build e testes, cria o commit da subtarefa e integra por `cherry-pick` em um
  worktree exclusivo da tarefa.
- O checkout do repositório base não é alterado e não há push nem deploy
  implícitos.
- Commit e integração são idempotentes: um retry após sucesso do Git e falha
  posterior do banco reutiliza o commit e reconhece que ele já foi integrado.
- Após a verificação, a subtarefa passa para `verified`; o Motor publica
  `SUBTASK_VERIFIED` e, atomicamente, reserva/publica a próxima
  `SUBTASK_EXECUTION_REQUESTED`.
- Quando todas as subtarefas estão `verified`/`superseded`, o Motor registra
  `terminal_status=completed`, confirma a integração e publica
  `TASK_EXECUTION_COMPLETED`.

### Limite atual

O fluxo event-driven agora chega até `completed`. Publicação remota, promoção
para a branch base e deploy permanecem etapas separadas e ainda não são
acionadas automaticamente pelo Motor v3.

### 20/09/2026 — capacidade de desenvolvimento

- O claim da primeira subtarefa consulta `motor.max_workers` e
  `motor.max_workers_per_project` na mesma transação e serializa concorrência
  bloqueando os registros de configuração.
- Sem vaga global ou do projeto, a tarefa é persistida em
  `motor_execution_wait_queue`; sua subtarefa continua `pending`.
- Ao concluir uma tarefa ou liberar a vaga por falha de execução, o Motor
  publica novos `TASK_READY_FOR_PROGRAMMING` para as entradas aguardando.
  Cada uma ainda passa pelo claim atômico, portanto os limites permanecem
  respeitados sem `pump` nem polling de decisão.

### 20/09/2026 — preflight de worktree

- `repo_path` persistido no namespace do host (`/home/alexandre/codigofonte/...`)
  é normalizado para o bind da API (`/data/workspace/projects/codigofonte/...`).
- O Motor valida a disponibilidade de Git, a visibilidade do repositório e a
  escrita na raiz de worktrees antes de iniciar uma subtarefa.
- O namespace de branches do runtime é `motor-v3-work/...`; ele não conflita
  com a branch histórica `motor-v3`.
- Diretórios de worktree incompletos e não registrados pelo Git são removidos
  antes de nova tentativa. Worktrees registrados são preservados e reutilizados.

### 20/09/2026 — recuperação de falha do programador

- O adaptador do Console recupera detalhes estruturados de uma sessão `failed`
  e, quando o provedor só devolve a mensagem genérica do histórico, produz a
  assinatura estável `SESSION_FAILED` para permitir failover e cooldown.
- A execução consulta a cadeia `DEV` de `project_model_selection`, respeita
  `motor_model_cooldown` e passa explicitamente o modelo para cada sessão.
- Cada tentativa usa uma nova geração/chave de sessão; uma sessão remota já
  encerrada não é reutilizada.
- Falhas de cota, rate-limit ou indisponibilidade entram em cooldown e a
  próxima tentativa usa o próximo modelo habilitado. O log operacional registra
  cada modelo, sua falha observável e o último erro, em vez de apenas
  "tentativas esgotadas".

### 13/12/2026 — sink de `motor_event_log` no EventLogger (D8, task-p2-1279 / subtarefa 2148)

- Auditado (analise-task-1279, D8): a tabela `motor_event_log` existia no
  schema e no bootstrap, mas nenhum INSERT no código — a trilha de mensagens
  vivia só em memória/stdout, e "consultar as tabelas para saber o que
  aconteceu" não fechava o ciclo de observabilidade do catálogo.
- Entregue: `src/bus/MySqlEventLogger.ts` — `LogSink` append-only (somente
  INSERT; sem UPDATE/DELETE/DDL) com `direction`, `message_type`,
  `tarefa_id`, `subtarefa_id`, `model`, `generation`, `correlation_id`,
  `payload_json`, `created_at`. Injetado em `start.ts` junto ao
  `EventLogger` do MessageBus.
- Guarda de payload: JSON serializado acima de 50k chars vira marcador
  `{truncated, chars, preview}` com início+FIM preservados via
  `truncateResultadoUtf8` (marcadores como `::DONE::` vivem na última linha);
  payload circular vira `{serializationError, keys}`; campos VARCHAR são
  cortados por BYTES (limite de coluna MySQL, não `.length`).
- Resiliência: o sink nunca lança. Falhas de banco são contabilizadas
  (`stats()`) e avisos suprimidos por surto (1ª falha + a cada N
  consecutivas, padrão MEMORY 2026-12-04), sem spam por mensagem e sem
  derrubar o bus (o `EventLogger.onMessage` ainda é a segunda barreira).
- Kill-switch operacional: `MOTOR_EVENT_LOG_DB_SINK=0` desliga o sink de
  banco no boot (stdout/memória permanecem).
- Retenção: o log é de alto volume e NÃO há expurgo embutido; limpeza é
  operação de manutenção (`DELETE ... WHERE created_at < ...`), nunca do
  sink. Índices adicionais só quando aparecer padrão de consulta real.
- Testes: `test/event-log-db-sink.test.ts` (6 casos, MySQL real em database
  scratch, DDL fiel a SHOW CREATE da base de produção) + `test/bus.test.ts`
  (17) verdes; typecheck limpo.

### 13/12/2026 — higiene do catálogo: 19 eventos-túmulo da 0075 desativados (migration 0129, task-p2-1279 / subtarefa 2149)

- Execução do §4 da `AUDITORIA-CATALOGO-EVENTOS-REACOES.md` (§7 da auditoria):
  `0129_motor_catalogo_higiene_eventos_mortos` faz soft-disable (`active=0`,
  zero DELETE) dos 19 eventos E36–E47/E48/E51/E52/E54–E57 da família de
  planejamento da 0075 que nunca foram conectados — 0 reações ativas, 0
  emissões, 0 ocorrências históricas — com os patterns e um marcador no `name`.
- Preservados: E49/E50/E53 (reações ativas da 0106; aguardam emissão — subtarefa
  2150/D4a), famílias governada (ids 58–64), November (E58–E61), feature_*/review_*.
- Colisão de prefixo E36–E42 resolvida no espaço ativo; regra nova para as irmãs:
  eventos D1–D7 nascem de **E62+** com cadeia atômica (evento+pattern+ação+reações
  ativas+emissão), nunca evento ativo sem reação ("meio-registrado").
- Evidência: `test/catalog-hygiene-migration-0129-mysql.test.ts` (estático + MySQL
  real em scratch: dano prévio no `motor_occurrences`, desativação exata, vivos
  intocados, idempotência, rollback). Produção recebe pelo pipeline de deploy
  (drizzle via journal) — nenhuma escrita manual em banco.

### 13/12/2026 — validação integrada D1–D8: paridade flag-off, E2E governed e consistência (task-p2-1279 / subtarefa 2153)

- Escopo: validação ponta-a-ponta do conjunto de correções da
  `AUDITORIA-CATALOGO-EVENTOS-REACOES.md` (D1–D8 + higiene), sem mudança de
  comportamento além das subtarefas anteriores.
- **E2E governed (MySQL real, scratch pré/pós-0133):**
  `test/catalogo-governanca-integracao.test.ts` (14 casos) prova a cadeia
  E68_PROVIDER_CONFIG_UNRESOLVED no writer canônico
  `recordProviderConfigUnresolvedBlock`: flag OFF → legado byte a byte com zero
  ocorrências; flag ON occ1 → bloqueio via primitiva `provider_config_block`
  SEM dupla escrita (terminal); flag ON occ2 → escaloc `chat_notify` alcançada
  (antes inalcançável sem a 0133) com o legado deduplicando; trilha
  `motor_occurrences` com count correto; `motor_event_log` recebendo as linhas
  do bus (D8 fecha o ciclo de observabilidade).
- **Buraco crítico descoberto e corrigido (0133):** a base real (projeto_640)
  NÃO tinha índice único em `motor_occurrences`, então o
  `INSERT ... ON DUPLICATE KEY UPDATE` do `EventClassifier` nunca incrementou
  (108 linhas / 54 escopos / MAX(count)=1) e TODAS as reações de occurrence ≥ 2
  eram inalcançáveis. `0133_motor_occurrences_escopo_unico` adiciona a coluna
  gerada `subtarefa_key = IFNULL(subtarefa_id,-1)` (NULLs não colidem em índice
  único) + dedupe agregador + UNIQUE (event_id, tarefa_id, subtarefa_key,
  generation), em procedimento-guardado (padrão 0003). O teste reproduz a base
  PRÉ-0133 no scratch e aplica a migration dentro do teste — prova de que a
  correção age sobre o defeito real.
- **Flags faltantes (0134):** 15 dos 30 `GOVERNED_FAILURE_POINTS` não tinham
  chave `governed_failure_<point>` em `motor_configuracoes` — permanentemente
  não-ativáveis. `0134` semeia as 15 com default '0' (behavioralmente idêntico
  à ausência: `parseFlag(undefined)→false`).
- **Higiene das reações-túmulo (0135):** a 0075 tinha semeado reações
  candidato-inativas (E36/E39/E57) e a 0129 tombstonou os eventos mas não as
  reações. `0135_motor_catalogo_higiene_reacoes_tumulo` desativa
  explicitamente essas reações + defesa genérica (nenhuma reação ativa aponta
  para evento desativado). Soft-disable auditável, sem DELETE.
- **Query de consistência do catálogo (prod, 13/12, somente SELECT):** 0
  patterns órfãos, 0 reações órfãs, 0 reações ativas em evento desativado, 0
  eventos E62–E72 meio-registrados, túmulos da 0129 desativados.
- **Suíte completa:** 320 arquivos / 3321 testes verdes + `tsc --noEmit` limpo
  na base da entrega. Evidências citadas pela auditoria
  (`primitives-feature-gf13`, `feature-event-emitter`,
  `gf13-feature-event-wiring-e2e`, `feature-catalog-gf13`,
  `governed-failure-handler`, `rollout-policy`) todas verdes.
- **Docs:** `docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md` §8.3.1
  registrado com o estado final D1–D8 + migrations 0129–0135 + rollout por flag.
