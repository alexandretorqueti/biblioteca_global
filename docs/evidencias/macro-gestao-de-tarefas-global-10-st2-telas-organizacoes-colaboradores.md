# Evidência — macro gestao-de-tarefas-global-10 · subtarefa 2 (frontend)

**Escopo:** telas Organizações e Colaboradores (customScreens, roleFilter
['admin']) + registro em `screens/registry.ts`/`config.ts` + entry-point do
master para o fluxo "admin cria organização pela UI".

## Arquivos criados/alterados

- `projects/gestao-de-tarefas-global/screens/OrganizacoesScreen.tsx` (novo) —
  `componentId "gestao-de-tarefas-global-organizacoes"`.
- `projects/gestao-de-tarefas-global/screens/ColaboradoresScreen.tsx` (novo) —
  `componentId "gestao-de-tarefas-global-colaboradores"`.
- `projects/gestao-de-tarefas-global/screens/registry.ts` — passa a exportar
  os dois componentIds usando o export `componentId` de cada tela (chave
  computada `[id]: Screen`, sem string solta).
- `projects/gestao-de-tarefas-global/config.ts` — itens do grupo
  Administração mudam de `kind: "cadastro"` (grade CRUD genérica) para
  `kind: "custom"` apontando para as telas; `roleFilter` de Colaboradores
  muda de `["admin", "gerente"]` para `["admin"]` (fronteira real do backend
  da subtarefa 1: `:slug/admin/colaboradores*` é exclusiva do admin).
- `projects/biblioteca-global/config.ts` — **entry-point do master**: item
  `organizacoes-gestao` ("Organizações (Tarefas)", `roleFilter ["admin"]`,
  `screen.componentId "gestao-de-tarefas-global-organizacoes"`).
- `apps/web/src/project/registry/__tests__/customScreens.test.tsx` — lista
  esperada de componentIds estendida na ordem de traversal
  (`gestao-de-tarefas-global-organizacoes` após canais-whatsapp, por vir na
  config do biblioteca-global; `...-colaboradores` após tarefa-fluxo, por vir
  no fim do grupo Administração da config gestao). Lógica do teste
  inalterada — apenas dados esperados.
- `projects/gestao-de-tarefas-global/screens/__tests__/OrganizacoesScreen.test.tsx` (novo, 8 testes)
- `projects/gestao-de-tarefas-global/screens/__tests__/ColaboradoresScreen.test.tsx` (novo, 10 testes)
- `projects/gestao-de-tarefas-global/screens/__tests__/MenuAdministracao.test.tsx` (novo, 7 testes)

## Decisões

### 1. Prefixo = slug da SESSÃO (`useAuth().projeto.slug`), com fallback ao slug do projeto
O bundle `http` antepõe o slug autenticado aos caminhos relativos — mas as
telas precisam funcionar em DUAS sessões: admin do projeto
(`/gestao-de-tarefas-global/admin/...`) e master
(`/biblioteca-global/admin/...`). Solução: `prefixo =
/${auth?.projeto?.slug ?? SLUG}` e chamadas relativas
(`GET admin/organizacoes` etc.) sempre via `bundle.http`. O controller da
subtarefa 1 trata a fronteira (guard por slug + `exigirMaster`/`exigirAdmin`),
e o `papelDaSessao` retornado pelo GET organizações dirige a UI (master vê o
formulário de criação; admin vê a própria organização somente-leitura com
hint de exclusividade do master).

### 2. Busca de usuários na sessão master: `GET :slug/admin/usuarios-candidatos?q=`
O enunciado sugeria `/api/usuarios/globais?search=` (GlobalAdminGuard). O
**contrato vigente da subtarefa 1 prevalece**: o controller expõe
`admin/usuarios-candidatos` também para o master (bootstrap do primeiro
admin — comentado no próprio controller), com data-minimization
(id/username/nome/email) e a mesma cadeia de guards das demais rotas
`admin/*`. A tela usa essa rota nas duas sessões; a barreira de ≥2 caracteres
é replicada no cliente (mesma mensagem literal) para evitar request fadada a
400.

### 3. Entry-point do master: item na config do biblioteca-global
Investigação: `apps/web/src/project/registry/projects.ts` agrega configs via
`import.meta.glob("../../../../projects/*/config.ts", { eager: true })` e o
registry de telas agrega `projects/*/screens/registry.ts` — **sem fronteira
de projeto**: o `componentId` declared em config resolve contra o registry
global em `GeradorSistema` → `renderCustomScreen` (packages/ui). Há precedente
de resolução cross-projeto? Não para telas de outro projeto de negócio, mas a
agregação é global por design (documentation/gerenteagentes já resolvem a
partir de outras configs). Não existe padrão canônico próprio da plataforma
para "admin de projeto em sessão master", então apliquei a alternativa
explícita do escopo: **item de menu na config do biblioteca-global com o
componentId da tela gestao** — provado em
`MenuAdministracao.test.tsx` ("renderiza a tela gestao dentro da sessão
master": clico o item na UI montada com a config master e o stub registrado
pelo componentId do registry do projeto gestao monta). Consequência de
visibilidade: o item só aparece com `roleFilter ["admin"]` e a própria rota
backend só atende master real (403 literal caso contrário).

### 4. roleFilter Colaboradores: admin|gerente → admin
A tela antiga era a grade CRUD genérica; os endpoints `:slug/admin/colaboradores`
da subtarefa 1 são exclusivos do admin da organização (`exigirAdmin`). Manter
gerente no menu criaria item que morreria em 403 ao montar. O bloqueio de
dados sensíveis por perfil continua no backend; a UI acompanha a fronteira.

### 5. Formulários sem `organizacaoId` no body
`POST admin/colaboradores` força a organização da sessão no service; a tela
nunca envia `organizacaoId` (teste asserts `"organizacaoId" in body ===
false`). Edição envia PUT **parcial** (diff só de campos alterados — espelha
o dto) e vínculo/desvínculo usa `PUT :id/usuario` (`{usuarioId}`/`{usuarioId:
null}`), mantendo o cadastro do colaborador no desvínculo.

### 6. Sync config→core (`npm run db:seed`) NÃO executado nesta subtarefa
A config versionada foi atualizada (fonte da verdade do registry web em
build-time). Persistir `configJson` do projeto em `projetos_captados` é
operação de deploy/integração (decisão do Alexandre, assim como a tarefa
1179 de wiring) — fora do escopo de código desta subtarefa.

## Convenções aplicadas

- UI não fala HTTP direto: tudo `bundle.http` (`useApi`), auth "access";
- `useRef` de montagem (sem setState pós-desmonta); parsing tolerante
  (`{papelDaSessao, organizacoes}`/`{items}`/array cru);
- MUI Grid v2 `size={{xs,md}}`, alvos ≥44px (`minHeight: 44`), Dialog
  `fullWidth maxWidth="sm"` sem min-width fixo;
- estados carregando/vazio/erro com mensagem **literal** da API + "Tentar
  novamente" (403/404/409/400 reproduzidos nos testes);
- `textAlign` movido para `sx` (a versão do @mui/icons-material/Button local
  não tipa a prop — lição: `UnlinkRounded` NÃO existe neste MUI; usei
  `LinkOffRounded`).

## Validação (tudo no worktree 1712/a1)

| Gate | Comando | Resultado |
| --- | --- | --- |
| Testes novos | `npx vitest run <3 arquivos>` | 25/25 verdes |
| Registry web | `npx vitest run apps/web/.../customScreens.test.tsx` | 3/3 verdes |
| Suíte padrão | `node scripts/run-vitest.mjs` (com `.env` do checkout principal) | **233 arquivos / 3016 testes exit 0** |
| Typecheck projeto | `npx tsc -p projects/gestao-de-tarefas-global/tsconfig.json` | 0 erros |
| Typecheck projeto master | `npx tsc -p projects/biblioteca-global/tsconfig.json` | 0 erros |
| Typecheck raiz | `npm run typecheck` | ver " fingerprint raiz" abaixo |
| Lint | `npx eslint <9 arquivos>` | 0 erros |
| Whitespace | `git diff --check` | limpo |
| Build | `npm run build` | ver abaixo |

**Notas de ambiente (lições novas):**
- O worktree NÃO tem `.env`; specs da API (ex.:
  `apps/api/src/__tests__/app-module-di.spec.ts`) falham com
  `Variável de ambiente ausente: JWT_SECRET` sem ele. Rodar a suíte com
  `set -a; source /data/workspace/projects/codigofonte/biblioteca-global/.env; set +a`
  (prova: spec isolado passa 1/1 com o env, falha só por env sem ele — não é
  regressão de código).
- jsdom: `useMediaQuery(md)` → drawer mobile **fechado**; teste de menu do
  GeradorSistema precisa clicar "Abrir menu" antes de assertar itens
  (asserts negativos sem abrir = falso positivo).
- `getByLabelText` exato falha em TextField `required` (MUI anexa asterisco
  no label) — usar regex.
