# Tarefa cross-project para a Biblioteca Global — Campo multipleChoice do CRUD genérico: endpoint de opções configurável, ordenação e label composto

> Texto pronto para abertura de tarefa na Biblioteca Global (slug `biblioteca-global`).
> Origem: tarefa-mãe **task-p2-1265** do GerenteAgentes ("Edição de tarefas"), subtarefa 4.
> Redigido em 2026-12-10 a partir do código da base `motor-v3-work/subtask-task-p2-1265-2080-a1` (commits `1fb3f12b`, `8af03296`, `3d918ec6`).

---

## Título sugerido

**Campo multipleChoice do CRUD genérico: endpoint de opções configurável, ordenação e label composto**

## Contexto

No GerenteAgentes, o campo "Depende das tarefas" (seleção de tarefas dependentes na inclusão e na edição de tarefas) precisa cumprir três requisitos do produto:

- **(a)** mostrar apenas tarefas ainda não concluídas (status não-final);
- **(b)** ordenar da mais nova para a mais antiga;
- **(c)** exibir o código da tarefa (`externalId`) antes do título;
- **(d)** permitir seleção de múltiplas tarefas.

Os fluxos do **Mapa de Agentes** (tela própria do Motor, `projects/gerenteagentes/screens/OperationMapScreen.tsx` e `TarefaForm.tsx`/`NovaTarefaScreen.tsx`) já foram conformados nas subtarefas 1–3 de task-p2-1265, consumindo o endpoint dedicado `GET /gerenteagentes/tarefas-com-status` com a regra canônica `projects/gerenteagentes/src/shared/tarefa-dependencia-opcoes.ts`.

A **tela genérica Projetos→Tarefas** da Biblioteca (CRUD gerado via `GeradorSistema`/`Cadastro` + `FieldMultipleChoice`) **não pode ser atendida do lado do Motor**, porque as três alavancas necessárias estão todas na plataforma:

1. a função `loadOptions` injetada pelo runtime da tela genérica é fixa e aponta para o CRUD genérico `GET /{slug}/{resource}`, sem caminho alternativo configurável;
2. essa chamada não envia `orderBy` e o payload do CRUD genérico para `tarefas` não carrega `status` (status canônico é derivado pelo Motor, não é coluna persistida);
3. o label das opções é lido de um único campo (`displayField`), sem template para "código — título".

Ou seja: sem mudança na Biblioteca, os requisitos (a), (b) e (c) são **inatingíveis na tela genérica** a partir do Motor — o Motor não controla a URL, a query nem o renderer de label do componente da plataforma.

## Diagnóstico com evidências (arquivos e linhas na base do monorepo)

### 1. `apps/web/src/project/ProjectContext.tsx` — `getLoadOptions` com query fixo

- Linha **123**: `getLoadOptions(resource: string)` do runtime `GeradorSistemaRuntime`.
- A função resolve o prefixo com `resolverPrefixoResource(projectSlug, resource)` e chama sempre `GET ${prefixo}/${resource}` com query **fixo**: `{ search, pageSize: 50 }` quando há busca, `{ pageSize: 100 }` quando não há (linhas ~128–138).
- **Não há `orderBy`**, não há filtro de status e **não há como configurar outro endpoint** — a config do campo não expõe `loadPath`. Qualquer tela de projeto que use `type: "multipleChoice"` com `resource: "tarefas"` na tela genérica recebe exatamente essa listagem paginada do CRUD genérico.
- Nota: o cliente tipado `RestEntityClient.list` (`packages/api-client/src/entity-client.ts`, ~linhas 55–70) **suporta** `orderBy` serializado (`campo:direction,...`), mas `getLoadOptions` não o utiliza — monta a URL diretamente via `bundle.http.request`.

### 2. `packages/api-client/src/entity-client.ts` — roteamento do CRUD genérico

- Linha **23**: `RESOURCES_COM_ENDPOINT_DEDICADO = new Set(["usuarios", "projetos"])`.
- Linhas **34–36**: `resolverPrefixoResource(slug, resource)` devolve `""` para resources dedicados e `/${slug}` para os demais — ou seja, `tarefas` sempre cai em `GET /{slug}/tarefas` (CRUD genérico). Não há mecanismo por config para redirecionar as opções de um campo para um endpoint dedicado fora dessa lista fechada.

### 3. `apps/api/src/modules/crud/crud.service.ts` — payload do CRUD genérico não traz status derivado

- Linha **664** (comentário no caminho de publicação de eventos do CRUD): *"`tarefas.status` não existe mais: o status canônico é derivado pelo Motor"*.
- Consequência para o campo de opções: a listagem genérica de `tarefas` não expõe o status operacional (pendente/em execução/concluída etc.), apenas a coluna persistida legada. O filtro (a) "só tarefas não concluídas" é impossível de aplicar pelo cliente a partir do payload do CRUD genérico, e a ordenação (b) também depende do Motor porque o CRUD genérico não recebe `orderBy` de `getLoadOptions`.

### 4. `packages/ui/src/components/fields/FieldMultipleChoice.tsx` + contratos — label de um único campo

- Linhas **108–110**: `getOptionLabel={(option) => String(option[config.displayField] ?? "")}` — o label vem de **um único campo** do registro; não há template/composition (ex.: `"${externalId} — ${titulo}"`).
- `packages/ui/src/types.ts` (~linhas 37–48): `MultipleChoiceConfig = MultipleChoiceFieldConfig & { data?, loadOptions? }` — `loadOptions` só existe **em runtime** (injetado pelo apps/web ou pela tela própria); a config serializável não pode carregá-lo.
- `packages/shared/src/field.ts` linhas **50–60**: `multipleChoiceFieldConfigSchema` é `.strict()` e aceita apenas `resource`, `idField`, `displayField`, `multiple`, `minimumSearchLength`, `debounceMs`, `noOptionsText`. **Não existe `loadPath`/query/label template** — e por ser `.strict()`, acrescentar chave nova na config de um projeto atual REJEITARIA a validação até a Biblioteca estender o schema.

## Requisitos da tarefa na Biblioteca Global

1. **Endpoint de opções configurável por campo/resource no multipleChoice.**
   Estender a config serializável (`packages/shared/src/field.ts` → `multipleChoiceFieldConfigSchema`, relaxando o `.strict()` com retrocompatibilidade) para aceitar um caminho alternativo de carregamento das opções — por exemplo `loadPath` (URL absoluta no API, ex.: `/gerenteagentes/tarefas-com-status`) e, se possível, `loadQuery` estático (ex.: `{"orderBy":"createdAt:desc"}`). O runtime `getLoadOptions` (`apps/web/src/project/ProjectContext.tsx:123`) deve priorizar `loadPath` quando presente, mantendo o fallback atual `GET /{slug}/{resource}` quando ausente.
   **Motivo concreto:** permitir que o Motor aponte o campo da tela genérica para `GET /gerenteagentes/tarefas-com-status`, que já ordena `createdAt desc` e devolve `externalId` + `status` derivado (ver "O que o Motor já entregou").
   Alternativa equivalente (a critério da equipe da Biblioteca, item (1) OU (1-alt)): **enriquecer a listagem do CRUD genérico** para o resource `tarefas` do projeto `gerenteagentes` com o status derivado pelo Motor (e aceitar `orderBy` em `getLoadOptions`), para que o endpoint genérico bastasse. A (1) é preferida por não acoplar o CRUD genérico à semântica de um resource específico.

2. **Label composto (código — título).**
   Suportar na config do multipleChoice um `displayField` com template (ex.: `"{externalId} — {titulo}"`) ou campo calculado, renderizado por `getOptionLabel` (`packages/ui/src/components/fields/FieldMultipleChoice.tsx:108–110`). Requisitos: fallback idêntico ao atual quando a config não usa template; tolerância a campos ausentes/vazios (hoje um campo ausente vira string vazia — o label composto deve esconder a parte vazia, não imprimir `—` solto). Se o item (1) for implementado apontando para `tarefas-com-status`, este requisito já fica satisfeito para o Motor pelo campo calculado `display` que o Motor anexa — mas a Biblioteca ainda precisa do template/campo-computado para **qualquer config serializável** usar, já que hoje `displayField` só aceita nome de coluna crua. Confirmar em planejamento qual das duas rotas (template no componente vs. campo calculado no payload) será a contrato.

3. **Retrocompatibilidade total.**
   Projetos existentes que não usam as chaves novas devem ter comportamento bit-a-bit idêntico (mesma URL, mesma query, mesmo label). A extensão do schema `.strict()` deve aceitar configs antigas sem mudança; testes da plataforma devem cobrir: config sem `loadPath` (fallback), config com `loadPath` (requisição na URL alternativa com `search`/`pageSize` preservados), `displayField` simples (atual) e `displayField` com template. Sem breaking change em `@alexandretorqueti/biblioteca-global-ui` (respeitar SemVer do pacote publicado).

## Critérios de aceite

- [ ] Config serializável do multipleChoice aceita endpoint alternativo (`loadPath`, e opcionalmente query fixo) e o runtime da tela genérica (`ProjectContext.getLoadOptions`) consome esse valor, com fallback intacto para `GET /{slug}/{resource}`.
- [ ] `displayField` admite label composto (template ou campo calculado documentado), com tratamento de parte ausente, e continua aceitando nome de coluna simples.
- [ ] Nenhum projeto existente muda de comportamento (suítes de `packages/shared`, `packages/ui`, `packages/api-client` e `apps/web` verdes; testes novos cobrindo os três requisitos).
- [ ] Contrato documentado no manual da plataforma (`MANUAL_DESENVOLIMENTO.md` / docs de config de projetos): formato de `loadPath`, query enviada pelo runtime, e semântica do template de label.
- [ ] Uma tarefa de exemplo no projeto `gerenteagentes` consegue, **pela tela genérica Projetos→Tarefas**, listar opções de dependência vindo de `/gerenteagentes/tarefas-com-status`, ordenadas (mais nova primeiro), filtradas (sem status final) e rotuladas `código — título` — sem código novo no Motor além do que já existe.

## Não-requisitos (escopo excluído)

- **Não duplicar telas**: a Biblioteca não deve criar tela própria de tarefas do Motor; a solução é genérica ao componente/CRUD.
- **Não mover o CRUD** nem reformar o `CrudController`/`crud.service.ts` além do necessário ao requisito (1-alt, se escolhido).
- Não implementar nada no lado do Motor: filtro/ordenação/label dos fluxos do Mapa já são responsabilidade do GerenteAgentes (task-p2-1265, concluída nas subtarefas 1–3).
- Não mexer em `RESOURCES_COM_ENDPOINT_DEDICADO` para adicionar `tarefas` à lista fechada (isso mudaria a rota de todo o CRUD do resource; o desejado é a config por campo).
- Não introduzir derivação de status de tarefas no CRUD genérico de outros projetos homônimos (`tarefas` existe em vários projetos; qualquer 1-alt deve ser gated ao projeto do Motor).

## O que o Motor já entregou (contrato esperado do cliente)

Para a Biblioteca planejar o consumo, o lado do cliente (GerenteAgentes) **já está conformado** nos fluxos próprios:

- **Endpoint dedicado**: `GET /api/gerenteagentes/tarefas-com-status?projetoId=<n>` — `projects/gerenteagentes/api/gerenteagentes.controller.ts:312` (`@Get('tarefas-com-status')`, roles admin/gerente/operador) → `gerenteagentes.service.ts:1572` (`listarTarefasComStatusCalculado`), com `orderBy(desc(tarefas.createdAt))` e status calculado a partir dos fatos operacionais (subtarefas/bloqueios), unindo dependências novas (`tarefaDependencias`) ao campo legado (`dependsOnTaskId`) no campo de resposta `dependsOnTaskIds`. Resposta: **array** de tarefas em camelCase com `id`, `titulo`, `descricao`, `tipo`, `status` (derivado), `externalId`, `projetoId`, `createdAt`, `updatedAt`, `dependsOnTaskIds`, `dependsOnTaskId`.
- **Regra canônica de opções** (`projects/gerenteagentes/src/shared/tarefa-dependencia-opcoes.ts`, commit `1fb3f12b` + testes): exclui a própria tarefa; exclui status final (`TASK_STATUS_FINAIS`, com preservação das já vinculadas); ordena `createdAt desc` (fallback `updatedAt`, empate → `id desc`); anexa `codigo = externalId || "#id"` e **`display = "código — título"`** — exatamente a convenção que o requisito (2) da Biblioteca precisa expor para configs serializáveis.
- **Fluxos conformes no Motor**: inclusão (commit `8af03296`: `TarefaForm.tsx`/`NovaTarefaScreen.tsx` usando `montarOpcoesDependencia` com `displayField: "display"` + `multiple: true`) e edição pelo Mapa de Agentes (commit `3d918ec6`: `OperationMapScreen.tsx` com `loadOptions` próprio ancorado em primitivos, corrigindo o reinício infinito do debounce causado por dependência instável do snapshot WebSocket — causa do campo não listar opções). Testes: `screens/__tests__/TarefaForm.dependencia.test.tsx`, `NovaTarefaScreen.dependencia.test.tsx`, `OperationMapScreen.test.tsx`, `src/shared/__tests__/tarefa-dependencia-opcoes.spec.ts`.

Quando a Biblioteca entregar os requisitos (1)+(2), o Motor passará a config do campo "Depende das tarefas" na tela genérica para `loadPath: "/gerenteagentes/tarefas-com-status"` + `displayField` composto, sem alteração adicional de código no projeto.
