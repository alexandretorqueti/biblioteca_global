# Macro gestao-de-tarefas-global-10 — subtarefa 3: Checklist de entrega

Data: 2026-12-02 · Worktree: `macro-gestao-de-tarefas-global-10/1713/a1` ·
Base: HEAD `a0157915` (subtarefa 2) · Estado: **sem commit** (entrega para
revisão/integração).

Escopo desta subtarefa: spec funcional HTTP dos endpoints admin + validação
completa (typecheck/lint/suíte/build) + evidências. Produtos:
`apps/api/src/modules/gestao-organizacoes/__tests__/gestao-organizacoes-admin.functional.spec.ts`,
correção de registro do `GestaoOrganizacoesModule` (ver §2) e este documento.

---

## 1. Contrato final de rotas expostas

Controller: `GestaoOrganizacoesController` (`@Controller()` sem prefixo;
caminhos completos abaixo). Cadeia de guards em todas: `JwtAuthGuard` →
`ProjectScopeGuard` → `EscopoGestaoOrganizacoesPorSlugGuard` (delega ao
`EscopoOrganizacaoGuard`/tenancy macro-2 APENAS quando `req.params.slug ===
gestao-de-tarefas-global` OU a sessão é do projeto `biblioteca-global` —
master; transparente para qualquer outro slug/projeto, sem tocar o banco de
colaboradores).

| Método | Path | Quem usa | Erros contratuais |
| --- | --- | --- | --- |
| GET | `/api/:slug/admin/organizacoes` | master (vê todas) e admin da organização (vê a própria, `papelDaSessao`) | 403 sem contexto de colaborador/sessão inválida |
| POST | `/api/:slug/admin/organizacoes` | **bootstrap MASTER** — cria org + primeiro admin (colaborador ativo com `usuarioId` + perfil `admin` no pivot `projetos_usuarios`) | 403 colaborador/master sem perfil admin; 400 body; 404 usuário global inexistente; 400 usuário inativo |
| GET | `/api/:slug/admin/colaboradores` | admin da organização lista os próprios | 403 master em rota de colaborador (frontier do service); 409 perfil não-admin (gerente) |
| POST | `/api/:slug/admin/colaboradores` | admin cria/vincula (`usuarioId` opcional) | 404 usuário inexistente; 400 inativo; 409 duplicidade ativa org/usuário; 400 `organizacaoId` divergente no body (camel/snake) |
| PUT | `/api/:slug/admin/colaboradores/:id` | admin edita (campos de cadastro) | 404 fora da organização; 400 body vazio; 409 duplicidade de vínculo |
| PUT | `/api/:slug/admin/colaboradores/:id/usuario` | vincular/desvincular (`usuarioId: null` desvincula, registro preservado) | 404 usuário inexistente; 400 inativo |
| GET | `/api/:slug/admin/usuarios-candidatos?q=` | busca p/ vínculo — **somente campos não sensíveis** (`id,nome,username,email`) e usuários ativos | 400 `q` com menos de 2 caracteres; 409 perfil não-admin |

Invariantes de tenancy (preservadas do service, macro-2): `organizacaoId` é
SEMPRE o da sessão — nunca do body/query; `usuarioId` do vínculo é validado
em `core.usuarios`; isolamento entre organizações verificado fim a fim.

## 2. Correção de registro do módulo (sombreamento de rotas — raiz real)

**Descoberta com evidência (dump do stack Express do app de teste):**
a nota de 2026-11-27 ("registrar ANTES do `CrudModule,` na lista de imports")
é **insuficiente**: o `RoutesScanner` do Nest registra controllers na ordem
de inserção dos módulos no grafo (DFS do scanner de dependências), e os
módulos custom importam `CrudModule` (para `PROJECT_DB_FACTORY` /
`EscopoOrganizacaoGuard`). O primeiro importador estático de `CrudModule` no
AppModule é o **HelpDeskModule** (linha 101 da lista) — o CrudController
entrava no router ~#170, antes do sino (#208), das visões (#216) e das
rotas admin (#218). Consequência: `GET :slug/admin/colaboradores` (3
segmentos) era casada por `:slug/:resource/:id` do CRUD → 404, e os
endpoints da subtarefa 1 (commit `e1b364c0`) **não respondiam em runtime**
apesar de verdes em unit/metadata.

**Correção aplicada (mínima, só o módulo desta macro):**
- `GestaoOrganizacoesModule` **não importa** `CrudModule` —
  `PROJECT_DB_FACTORY` e `EscopoOrganizacaoGuard` chegam via `@Global()` do
  próprio CrudModule (mesmo padrão documentado de `encomendas-registro`,
  `ocorrencias` e `painel-portaria`, que não importam e resolvem igual);
- registro movido para **antes do `HelpDeskModule`** no `AppModule` (primeiro
  importador estático de CrudModule). Resultado no stack: admin #165–171,
  CRUD #177+; `GET/POST/PUT :slug/admin/...` respondem pelo controller certo.
- As rotas admin usam literal `admin` no 2º segmento — nenhum outro módulo
  possui rota dessa forma; nenhuma rota alheia foi reordenada.

**Shadowing pré-existente mantido INTENCIONALMENTE (fora do escopo):** sino
(`GET :slug/notificacoes`, 2 seg) e visões (`GET :slug/visoes/resumo`, 3 seg)
continuam casadas pelo CRUD — eles importam `CrudModule` (entraram depois
dele no grafo desde as macros 5/9). Promovê-los romperia
`gestao-tarefas-global-tenancy.functional.spec.ts`, que hoje valida o shape
CRUD `{items}` nesses caminhos, e exigiria reordenar módulos de outras
macros. O spec desta subtarefa **pina os fingerprints do respondedor da
base** (200+`{items}` no sino-2-seg; 404 "Resource não encontrado" no
visões) para provar que esta fiação não alterou roteamento alheio, e
verifica o contrato do sino pela rota própria não colidente
`GET :slug/notificacoes/nao-lidas/contagem` → `{contagem: number}`.
**Recomendação:** tarefa futura única para os 5 módulos (import @Global +
reposicionar bloco acima de HelpDesk), com adaptação coordenada do
tenancy.functional.

**Entry-point MASTER da UI (decisão consolidada com a subtarefa 2):** o
bundle web antepõe o slug autenticado à rota, então o bootstrap é chamado
como `POST /api/biblioteca-global/admin/organizacoes` em sessão master — o
`EscopoGestaoOrganizacoesPorSlugGuard` reconhece sessão master
(`req.scope.projeto.slug === biblioteca-global`) e delega o contexto; o
handler exige perfil `admin` no pivot (`exigirMaster`). A tela Organizações
(st2) mostra o formulário de criação apenas para sessão master-admin;
admin de organização opera Colaboradores com `:slug` do projeto de gestão.

## 3. Spec funcional — cobertura (13 casos, todos verdes)

`apps/api/src/modules/gestao-organizacoes/__tests__/gestao-organizacoes-admin.functional.spec.ts`
(app Nest real + supertest + login real + select-project; fixtures com
run-id `Date.now()`; `afterAll` limpa o banco **antes** de `app.close()`):

1. bootstrap master E2E: cria org + primeiro admin + **perfil admin no
   pivot `projetos_usuarios` verificado no core**; o novo admin logado
   acessa `:slug/tarefas` sem 403 (prova do destrave real do tenancy);
2. `GET admin/organizacoes`: master vê todas (`papelDaSessao=master`);
   admin A recebe apenas a própria;
3. isolamento A×B: admin A não lista nem edita colaborador de B (404);
   B edita o próprio (200);
4. 403: master em rota de colaborador; colaborador em
   `POST admin/organizacoes`; master sem perfil admin no pivot em POST;
5. 404: `usuarioId` global inexistente no cadastro e no vínculo;
6. 409: perfil gerente bloqueado nas rotas de gestão (listagens e
   candidatos);
7. 409: duplicidade de vínculo ativo por organização/usuário (POST e PUT);
8. 400: `organizacaoId`/`organizacao_id` divergente no body (camel e
   snake; organização é sempre a da sessão);
9. 400: `q` curto na busca de candidatos; body vazio no update; usuário
   global inativo no vínculo;
10. não-sombreamento: `GET :slug/colaboradores?usuarioId=` (CRUD, com
    filtro correto), fingerprint do respondedor da base para
    `:slug/notificacoes` e rota própria do sino (`{contagem}`);
11. não-sombreamento: fingerprints de `:slug/visoes/resumo` (404
    "Resource não encontrado" — respondedor da base inalterado) e
    `POST :slug/tarefas/:id/delegar` (responde pelo fluxo; 500 = bug
    `req`-nu pré-existente aceito como fingerprint);
12. outro slug não toca a tenancy: `documentacao/admin/colaboradores` →
    404 "existe apenas no projeto gestao-de-tarefas-global";
    `documentacao/admin/organizacoes` → 403 "contexto não resolvido"
    (guard transparente, zero consulta de colaborador);
13. desvincular (`PUT :id/usuario` com `usuarioId: null`) → o usuário
    antes vinculado passa a tomar **403 do `EscopoOrganizacaoGuard`**
    (`SemColaboradorAtivoError`) ao acessar `:slug/tarefas`.

## 4. Validação final (comandos + resultados, estado final)

| Gate | Comando | Resultado |
| --- | --- | --- |
| Typecheck raiz | `npm run typecheck` | exit 2 = **baseline idêntico**: 22 erros, todos em `vitrine-publica` (pré-existentes desde a base `dae7a260`); zero nos arquivos desta subtarefa |
| tsc da API | `npx tsc -p apps/api/tsconfig.json --noEmit` | 22 erros = mesmo baseline, nenhum em `gestao-organizacoes` |
| Lint | `npx eslint <3 arquivos alterados>` | **0 problemas** |
| Suíte completa | `node scripts/run-vitest.mjs` (com `.env` + `PSP_PROVIDER=mercadopago`) | **exit 0 — 233 arquivos / 3016 testes** (inclui os unit desta macro; funcionais excluídos por design) |
| Spec funcional (esta subtarefa) | `npx vitest run -c /tmp/vitest-gestorg-admin.config.mts --no-file-parallelism` com `.env` da biblioteca + `PSP_PROVIDER=mercadopago TZ=UTC` | **exit 0 — 13/13** (~4,7s) |
| Build | `npm run build` | **exit 0** (só o chunk-size warning pré-existente do rolldown) |
| Whitespace | `git diff --check` | limpo |
| Migrations | — | **nenhuma criada** (tabelas já existem); nenhum `drizzle` gerado |
| Dependências | — | **nenhuma adicionada**; nenhum arquivo de config do OpenClaw tocado |

Arquivos alterados nesta subtarefa: `apps/api/src/app.module.ts` (registro
+ comentário), `apps/api/src/modules/gestao-organizacoes/gestao-organizacoes.module.ts`
(diagrama de imports + comentário), spec funcional novo. Scratch de debug
(`apps/api/tmpdbg/`, configs em /tmp) removido; nada commitado.

Receita da config-temporária (lição 2026-11-27, confirmada): objeto puro
`export default { root: <worktree>, test: { include:[<spec>], exclude:
["**/node_modules/**","wt-*/**","**/dist/**"], globals, environment:"node",
setupFiles:["./test/setup.ts"] } }` em `/tmp`; rodar serial
(`--no-file-parallelism`); `set -a; . .env; set +a; export
PSP_PROVIDER=mercadopago TZ=UTC` do diretório do worktree.

## 5. Limitações ambientais conhecidas (sem maquiagem)

- **`PSP_PROVIDER` obrigatório**: a base `dae7a260` exige `PSP_PROVIDER`
  exportado para boot da API; o `.env` do checkout principal não o define
  → specs funcionais morrem com "Variável de ambiente ausente" se rodados
  sem `export PSP_PROVIDER=mercadopago` (falso positivo de infra).
- **`*.functional.spec.ts` são excluídos do runner por design**
  (`vitest.config.ts`) → a evidência E2E roda separada, serial (fixtures
  usam `Date.now()` e compartilham o MySQL; em paralelo colidem com
  `ER_DUP_ENTRY`).
- **fluxo-e2e da base (11 testes)**: falham idênticos SEM as mudanças desta
  macro (provado por `git stash -u` na subtarefa 1) — causa: controllers
  `fluxo/visões/anexos` com `req` nu sem `@Req()` → 500. Fora do escopo;
  este spec aceita o fingerprint (item 11).
- **auth.functional (6) e provisionamento.functional (3)**: drift de estado
  do core compartilhado (esperam 5 projetos do seed; há mais) —
  pré-existente, documentado em 2026-11-27; não executados nesta entrega.
- **shadowing CRUD×sino/visões** (§2): pré-existente, mantido, recomendado
  tratamento em tarefa própria.
- **PostDeployVerifier do motor**: `projeto_640.motor_subtask_commits`
  inexistente (2026-10-27) — verificação pós-deploy fica `failed`, não
  bloqueia deploy_requests; alheio a esta subtarefa.
