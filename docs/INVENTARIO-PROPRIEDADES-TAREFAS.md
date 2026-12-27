# Inventário de propriedades da tabela `tarefas` × exibição em tela

Task **task-p2-1371** ("Informações e feedback no mapa de agentes"), subtarefa 1.

Varredura completa das colunas de `projects/gerenteagentes/schema.ts` (tabela `tarefas`, ~linhas 371–425), indicando onde cada propriedade passa a ser exibida após esta subtarefa. Sem nova coluna/migration: tudo abaixo já persiste; o que muda é a **exposição normalizada** via API + destino de UI (subtarefas 2+).

## Contratos expostos por esta subtarefa

| Endpoint | Payload | Campos novos garantidos |
|---|---|---|
| `GET /api/gerenteagentes/tarefas-com-status` | lista (`listarTarefasComStatusCalculado`) | `pausada, pausedAt, autoStart, urgente, maxRework, hardTimeoutMs, externalId, funcionalidadeId, tipo, bootRetryCount, createdAt, updatedAt` por tarefa (helper privado `camposTarefaVisiveis`; aceita linha drizzle camelCase ou payload cru do motor snake_case) |
| `GET /api/gerenteagentes/tarefas/:id/motor-detail` | detalhe (`motorDetailTarefa`) → objeto `task` | mesmos campos em camelCase (`task.pausada`, `task.pausedAt`, …); fonte = linha drizzle da API com fallback para o payload bruto do motor (`SELECT t.*` em snake_case) |

**Fonte única do estado de pausa:** `paused_at != null`. Não existe coluna booleana nova: `iniciarTarefa` limpa `paused_at` e `pausarTarefa` grava; a UI deriva via `pausada`. Endpoints start/pause/resume não mudaram.

## Inventário por propriedade

| Coluna (schema.ts) | Tipo/default | Exposta na listagem? | Exposta no detalhe? | Onde passa a ser exibida (UI — subtarefas seguintes) |
|---|---|---|---|---|
| `id` | bigint PK autoincrement | ✅ (legado) | ✅ (legado) | Identificador interno; já visível nas URLs/edit links existentes |
| `external_id` (`externalId`) | varchar(64) unique, NULLável | ✅ **novo** (normalizado como string|null) | ✅ **novo** (`task.externalId`) | Detalhe da tarefa + bolinha (tooltip), usado para correlacionar com o motor/branches `motor/<id>/…` |
| `projeto_id` (`projetoId`) | bigint FK notNull | ✅ (legado, via vínculo projeto) | ✅ (legado) | Já exibido no cabeçalho do mapa/detalhe |
| `origem_projeto_id` (`origemProjetoId`) + slug/nome derivados | bigint FK NULLável (migration 0140) | ✅ (via `resolverOrigemProjetoPorIds`, legado desta task family) | ✅ (`task.origemProjeto*`, legado) | Bloco "Projeto de origem" no detalhe quando `origemDivergente` — já existente, mantido |
| `titulo` | varchar(200) notNull | ✅ (legado) | ✅ (legado) | Bolinha e título do detalhe — já exibidos |
| `descricao` (`tarefa.descricao`) | text NULLável | n/a na lista (peso alto) | ✅ (canônica p/ aba Resumo, desde task anterior) | Aba Resumo do detalhe — já exibida; não entra na bolha da listagem por tamanho |
| `tipo` enum(`desenvolvimento`\|`automacao`\|`verificacao`) default `desenvolvimento` | **novo** normalizado como string|null nos dois payloads | **novo** (`task.tipo`) | Badge/ícone de tipo na bolinha e chip no cabeçalho do detalhe (subtarefas UI) |
| `ultima_mensagem_erro` (`ultimaMensagemErro`) | text NULLável | parcial (já chega em outros endpoints operacionais) | via motor-detail (`errorMessage` quando o motor a expõe) | Faixa de erro no topo do detalhe + indicador vermelho na bolinha quando status=blocked/fail (UI); fonte canônica separada da descrição para falhas não sobrescreverem o texto original |
| ~~status~~ materializado | **REMOVIDO** (migration 0030) — derivado pelo motor via fatos operacionais (`DerivedTaskStatus.ts`) | ✅ calculado (`motorTask.status`, legado) | ✅ calculado (legado) | Cor/estado da bolinha vem do status DERIVADO, nunca de coluna — manter assim |
| `max_rework` (`maxRework`) int notNull default 3 | **novo** number|null nos dois payloads | **novo** (`task.maxRework`) | Detalhe: campo "Tentativas máximas de rework" junto dos limites; útil ao interpretar contador de rework das subtarefas |
| `hard_timeout_ms` (`hardTimeoutMs`) bigint mode number NULLável | **novo** number|null nos dois payloads (coerção segura bigint→number) | **novo** (`task.hardTimeoutMs`) | Detalhe: campo "Tempo máximo por execução"; formatar como duração legível (ms → h/min/s) na UI |
| `depends_on_task_id` (`dependsOnTaskId`) + N:N `tarefa_dependencias` | bigint FK self-reference NULLável (coluna legada convivendo com a tabela N:N) | ✅ combinadas e deduplicadas em `dependenciasIds`/`dependencias` (legado desta task family) | ✅ idem no detalhe (com títulos/status das dependências) | Bloco "Depende de" no detalhe — já existente, mantido; bolinha exibe marcador quando tem dependências bloqueantes (UI) |
| `auto_start` (`autoStart`) boolean notNull default false | **novo** boolean normalizado nos dois payloads | **novo** (`task.autoStart`) | Indicador on/off na bolinha (badge discreto) + chave no cabeçalho do detalhe ("Auto-start: ligado/desligado") — era visível só no formulário de edição antes desta subtarefa |
| `urgente` boolean notNull default false (migration 0128) | **novo** boolean normalizado nos dois payloads | **novo** (`task.urgente`) | Destaque visual forte na bolinha (ex.: anel/borda vermelha ou ícone ⚡) + chip "Urgente" no detalhe — modo urgente executa direto na branch base segurando a trava única de deploy, informação crítica para o operador entender por que outras tarefas esperam |
| `plan_coverage` json NULLável | não exposto nesta subtarefa (payload grande/estruturado do analista) | n/a | n/a (endpoint próprio de plano existe fora deste escopo) | Aba própria de plano/cobertura no futuro; fora da bolha e fora do bloco simples do detalhe por ser JSON estruturado — decisão registrada aqui para não virar lacuna silenciosa |
| `paused_at` (`pausedAt`) timestamp NULLável | ✅ **fonte única**: deriva `pausada = pausedAt != null` em ambos os payloads (sem coluna nova/migration) | ✅ **novo** (`task.pausedAt`, `task.pausada`) | Bolinha: indicação clara de pausada (ex.: ícone ⏸ / opacidade reduzida + tooltip "Pausada desde <data>"); detalhe: botão único Iniciar OU Pausar conforme estado (subtarefas UI); criado/atualizado pelos endpoints existentes sem mudança de semântica |
| `boot_retry_count` (`bootRetryCount`) int notNull default 0 | **novo** number|null nos dois payloads (fallback 0 quando ausente, coerente com o default da coluna) | **novo** (`task.bootRetryCount`) | Detalhe: campo "Tentativas de boot" visível só quando > 0 (retry de inicialização é exceção que merece atenção); já existe label canônico em schema.ts (~l.1380) |
| `funcionalidade_id` (`funcionalidadeId`) bigint FK NULLável (GF1; FK criada na migration — tabela declarada depois no arquivo) | **novo** number|null normalizado nos dois payloads (com fallback para snake_case do payload cru do motor) | **novo** (`task.funcionalidadeId`) | Chip/cabeçalho do detalhe mostrando a funcionalidade vinculada (nome resolvido via endpoint de funcionalidades); bolinha pode exibir marcador discreto quando vinculada. Já alimenta `bloqueios_funcionalidade_ativos` no detalhe (GF12), agora com o vínculo explícito também exposto |
| `created_at` (`createdAt`) timestamp notNull default now() | **novo** Date/string|null normalizado nos dois payloads | ✅ **novo** (`task.createdAt`) | Detalhe: linha "Criada em"; tooltip na bolinha com data completa de criação/última atualização (formato PT-BR `DD/MM/AAAA HH:mm`, padrão do chat da Isa) |
| `updated_at` (`updatedAt`) timestamp notNull onUpdateNow() | **novo** Date/string|null normalizado nos dois payloads | ✅ **novo** (`task.updatedAt`) | Detalhe: linha "Atualizada em"; usado pela UI para ordenação/recentes e frescor do dado exibido na bolinha |

## Status de exibição na UI (implantado pela subtarefa 5)

O bloco **"Propriedades da tarefa"** foi implantado na aba Resumo do detalhe do Mapa de agentes (`OperationMapScreen.tsx`, `renderSummaryTab`, `data-testid="task-propriedades"`), fechando o destino de UI das linhas acima:

- Chips: `Pausada` (sim/não + "desde" por `pausedAt`, fonte única do backend; reflete o clique otimista do botão único da subtarefa 3), `Início automático` (autoStart), `Urgente`, `Tipo`, `Máx. de retrabalho` (maxRework), `Timeout rígido` (hardTimeoutMs formatado como duração h/min/s), `Tentativas de boot` (bootRetryCount; destaque quando > 0), `Funcionalidade` (nome resolvido do estado de funcionalidades já carregado; fallback `#<id>`), `ID externo` (externalId, monoespaçado).
- Linha de datas: `Criada em` / `Atualizada em` via `formatarDataHora` no fuso do usuário.
- Precedência de fonte: `detail.task` (motor-detail) → `selected` (tarefas-com-status) → neutro (`—`/`Não pausada`/boot `0`) — sem chamadas novas.
- Propriedades deliberadamente **fora** do bloco por já terem exibição própria: `id`/`titulo` (cabeçalho), `status` (chip de status + bolinha), `descricao` (topo do resumo), `depends_on_task_id`/N:N (bloco "Depende das tarefas"), `origem_projeto_id` (chip "Projeto de origem" quando divergente), `ultima_mensagem_erro` (Alert de bloqueio), `plan_coverage` (sem exibição simples — justificativa na tabela acima).
- Testes de renderização: `screens/__tests__/OperationMapScreen.propriedades.test.tsx`.

## Regras registradas

- `pausada` é sempre derivada — qualquer fonte futura de estado de pausa deve continuar escrevendo apenas `paused_at`.
- Coerção numérica segura (bigint→number, string→number) centralizada em `camposTarefaVisiveis`; valores ausentes viram neutros (`null`/`false`) para não quebrar consumidores nem mocks.
- Normalização aceita camelCase (drizzle/API) E snake_case (motor `SELECT t.*`) no mesmo helper — um único ponto para contratos irmãos (evita a classe de bug "gate corrigido num ponto, irmãos esquecidos").
