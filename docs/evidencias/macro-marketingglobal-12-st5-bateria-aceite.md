# Evidências — macro-marketingglobal-12, subtarefa 5: bateria integrada de aceite

**Tarefa:** macro #11, posição 12/14 — "API para agentes (OpenAPI + API key
Produtor) e séries programáticas" (REQ-F-003, REQ-F-005, REQ-NF-007)
**Subtarefa:** 5 — verificação integrada dos critérios de aceite + registro de
evidência (suite consolidada, canário de segredo, bateria vitest a partir da ROOT)
**Data:** 2026-12-06 (UTC) · **Worktree:** `macro-marketingglobal-12/1877/a1` ·
**Base:** HEAD `248159df` (subtarefa 4) · **Estado:** sem commit (entrega para
revisão/integração)

## Produto desta subtarefa

- `apps/api/src/__tests__/aceite-agentes-series.spec.ts` — bateria integrada
  (21 testes nomeados) sobre **uma única stack HTTP real do Nest** com os
  controllers das subtarefas 1–4 (`AgenteApiController`, `SeriesController`,
  `GeracaoController`, `AprovacaoController`, `AgendaController`), guards
  reais (`ApiKeyGuard → PrincipalProdutorGuard`;
  `ChaveApiKeyNegadaGuard → JwtAuthGuard → ProjectScopeGuard → RolesGuard`),
  `MaquinaFluxoService`/`FluxoService` reais, repositórios em memória (zero
  MySQL) e adapter LLM fake determinístico (custo zero). Suite negativa
  embutida. Documento OpenAPI gerado no bootstrap da própria stack
  (`registrarOpenApi` antes do `app.init()`, mesma ordem do `main.ts`).

## 1. Critério de aceite → teste nomeado (todos passando)

| # | Critério da tarefa | Teste(s) nomeado(s) | Resultado |
| --- | --- | --- | --- |
| AC1 | `POST /api/briefs` com key entra como rascunho | `AC1: brief via API key nasce rascunho com criado_por=agente:<label> e zero jobs enfileirados` · `AC1 (negativo): payload pedindo status aprovado_geracao é ignorado — rascunho com nota e auditoria` · `AC1 (negativo): enum inválido e payload vazio → 400 sem escrever brief` | 3/3 ✓ |
| AC2 | Sem key/escopo errado retorna 401/403 | `AC2: sem key → 401; key desconhecida/revogada/inativa → 401 com a mesma mensagem (sem oráculo)` · `AC2: key válida sem o escopo da rota → 403 citando o escopo exigido + negação auditada` · `AC2: key sem escopo algum → 403 em toda a facade; escopo certo → 200 (jobs:ler)` · `AC2: key sem jobs:transicionar → 403 em PATCH /api/jobs/:id` | 4/4 ✓ |
| AC3 | OpenAPI gerado e acessível | `AC3: GET /api/openapi.json responde 200 com documento openapi 3.x igual ao gerado no bootstrap` · `AC3: documento contém os paths da facade de agente com seus verbos e o securityScheme api-key (header x-api-key)` · `AC3: Swagger UI (/api/docs) acessível em modo dev e série UC-06 documentada` | 3/3 ✓ |
| AC4 | Série N=10 cria 10 briefs numerados (UC-06) | `AC4: série N=10 via JWT admin cria exatamente 10 briefs rascunho numerados 1/10..10/10, vinculados e com tema do LLM` (+ 3 negativos: faixa 2..50 → 400 sem tocar LLM/banco; gerente ok/operador 403/sem token 401; LLM indisponível → 502 sem briefs) | 4/4 ✓ |
| AC5 | Agente não dispara geração sem aprovação Admin | `AC5: POST /api/geracao/solicitar com x-api-key (válida ou não) → 403 ANTES do JWT; service nunca chamado` (idem `/api/aprovacao/aprovar`, `/api/agenda/agendar` e `/api/series`) · `AC5: facade só conhece a aresta gerando→pronta — aprovada/publicada/fila → 409, peça não avança` · `AC5: a única porta de aprovação é humana — JWT admin atinge o service, key não` | 6/6 ✓ |
| Canário | Nenhum valor de key/segredo em respostas, logs ou storage | `canário: tráfego completo (positivo+negativo) não revela nenhum token em resposta, auditoria, dump, storage ou OpenAPI` | 1/1 ✓ |

Comando da bateria focada (a partir da ROOT, config raiz):

```
node --no-experimental-strip-types node_modules/vitest/vitest.mjs run \
  apps/api/src/__tests__/aceite-agentes-series.spec.ts \
  apps/api/src/__tests__/openapi.spec.ts \
  apps/api/src/modules/apikeys apps/api/src/modules/agenteapi apps/api/src/modules/series
# → apikeys 14 ✓ · agenteapi 30 ✓ · series 37 ✓ · aceite 21 ✓ (+ openapi 8 ✓ com env de deploy)
```

## 2. Bateria completa a partir da ROOT (config raiz) — obrigatório

`node scripts/run-vitest.mjs` executado na **raiz do worktree** com o ambiente
de deploy simulado inline (sem gravar `.env`; ver §4):

```
Test Files  316 passed (316)
     Tests  4551 passed | 14 skipped (4565)
  Duration  18.14s
exit=0
```

A spec integrada da subtarefa 5 está coletada e passando na bateria
(`✓ apps/api/src/__tests__/aceite-agentes-series.spec.ts (21 tests)` — 254ms;
reproduzido 267ms na execução do estado final, mesmos 316/4551/14, exit 0).

## 3. Armadilha conhecida confirmada — nunca rodar dentro de `apps/api`

```
cd apps/api && node ../../node_modules/vitest/vitest.mjs run src/__tests__/aceite-agentes-series.spec.ts
→ Error: Cannot find module '.../apps/api/test/setup.ts'
→ Test Files 1 failed (1) — Tests: no tests
```

Sem o config raiz o `setupFiles` (`./test/setup.ts`) e o include/exclude
globais não resolvem e a coleta quebra. A bateria validada nesta evidência foi
rodada exclusivamente a partir da ROOT com `vitest.config.ts` raiz (direta ou
via `npm test` → `scripts/run-vitest.mjs`).

## 4. Dependência de ambiente (pré-existente, não introduzida)

- `apps/api/src/__tests__/openapi.spec.ts` (st3) sobe o **AppModule completo**
  e exige as variáveis do ambiente de deploy (`JWT_SECRET`, `COFRE_ENCRYPTION_KEY`,
  `AUTH_CODE_SECRET`, `PROVISION_TOKEN`, `TENANT_INGEST_TOKEN`, `FORJADOR_TOKEN`,
  `MYSQL_*`, defaults `PSP_*` já embutidos no spec). Sem elas o `beforeAll`
  falha com `Variável de ambiente ausente: …` (1 failed/8 skipped); com o
  ambiente simulado inline (valores fictícios de spec) → **8/8 ✓**, incluindo o
  anti-drift facade↔documento. O gate de deploy supre essas variáveis por
  `task-environment.json` (`.env`). A bateria §2 rodou com esse mesmo ambiente
  simulado.
- A spec integrada desta st5 **não** depende de env de deploy (monta a própria
  stack com `JwtModule.register`), e por isso vale como teste de aceite em
  qualquer worktree.
- `tsc --noEmit -p apps/api`: 35 erros **pré-existentes**, todos em arquivos
  fora do escopo da tarefa (`vitrine-publica/*` specs+service,
  `aprovacao/__tests__/audit-log-imutabilidade.spec.ts`,
  `crud/__tests__/marketingglobal-escopo.spec.ts` — typing de mocks drizzle);
  **zero** erros nos arquivos desta tarefa. A suíte vitest (pipeline esbuild,
  sem typecheck) passa 100%.
- ESLint na spec nova: 0 erros. `git diff --check`: limpo.

## 5. Canário de segredo — superfície verificada

Seis valores de token distintos (produtor, leitor, sem-escopo, revogada,
inativa, desconhecida) trafegaram por toda a facade e pelos gates JWT.
Verificado **ausente** em:

1. corpo/texto de TODAS as respostas HTTP do teste (201, 400, 401, 403, 409,
   502, 200 de listagem, `/api/openapi.json`);
2. `repoKeys.auditoria` e `repoAgente.auditoria`/`repoSeries.auditoria`
   (trilhas de auditoria em memória);
3. `repoKeys.dump()` — a linha guarda apenas `tokenHash` (SHA-256 hex,
   `^[0-9a-f]{64}$`, `=== hashDeToken(token)` e `!== token`) + `chaveRef`
   (ponteiro do cofre, null no fixture);
4. objetos do `storage` fake (nenhuma key em chaves/etag/metadados);
5. documento OpenAPI serializado (descreve o header `x-api-key`, nunca valores).

## 6. Lacuna da 16ª entidade (`api_keys`) — estado confirmado

- Registrada em `projects/marketingglobal/docs/ESPEC-CRUD.md` pela st1
  (2026-12-06, macro #11 pos. 12/14): 16ª entidade derivada da especificação
  (UC-10/REQ-NF-007/REQ-F-003), **fora do JSON canônico original da geração
  #11**; sem tela no CRUD genérico (veto total na extensão de escopo —
  regression: `marketingglobal-escopo.spec.ts`, 16 tabelas descobertas, veto
  inclusive de leitura); superfície única `/api/apikeys`; token exibido uma
  única vez na criação/rotação; persistência só de SHA-256 + ponteiro do cofre.
- Esta subtarefa reconfirmou o containment por e2e: AC2 (401/403 na facade),
  AC5 (403 on-key nos gates humanos) e o canário §5 — sem ampliar a lacuna
  (nenhuma rota nova de leitura de segredo foi exposta).

## 7. Verificações executadas (resumo)

| Verificação | Resultado |
| --- | --- |
| Spec integrada st5 (21 testes nomeados, ROOT + config raiz) | PASSOU |
| Bateria focada da tarefa (apikeys+agenteapi+series+openapi+st5) | PASSOU (110 testes: 102 ✓ imediatos + 8 ✓ do openapi com env de deploy; 0 falhas) |
| `node scripts/run-vitest.mjs` (bateria completa, ROOT) | PASSOU — 316 arquivos, 4551 testes, 14 skipped, exit 0 |
| Armadilha "rodar dentro de apps/api" | CONFIRMADA quebrando coleta (§3) — mitigada rodando da ROOT |
| Canário de segredo (respostas/auditoria/dump/storage/OpenAPI) | PASSOU — zero vazamento |
| ESLint (arquivo novo) | PASSOU |
| `git diff --check` | PASSOU |
| `tsc -p apps/api` | 35 erros pré-existentes fora de escopo; 0 na tarefa (§4) |

## 8. Arquivos tocados pela subtarefa 5

- criado: `apps/api/src/__tests__/aceite-agentes-series.spec.ts`
- criado: `docs/evidencias/macro-marketingglobal-12-st5-bateria-aceite.md` (este)
- atualizado: `projects/marketingglobal/docs/CONTEXTO-ANALISTA.md` (registro da
  tarefa pos. 12/14 + lacuna da 16ª entidade)
- atualizado: `projects/marketingglobal/docs/ESPEC-CRUD.md` (apenas nota de
  reconfirmação da lacuna `api_keys` pela bateria st5 — textual, aditivo)
