# Manual de Desenvolvimento — Biblioteca Global v2

Este manual é a regra operacional da plataforma `biblioteca-global`. A especificação de produto continua em `POC_DEFINICOES.md`; em divergência, preserve a API pública, identifique a intenção e aplique a menor correção compatível.

## 1. Arquitetura

- Monorepo npm workspaces, Node 22+, TypeScript estrito, React 19, MUI 7, NestJS 11, Drizzle e MySQL 8.
- `packages/ui`: componentes sem HTTP.
- `packages/api-client`: única camada HTTP do frontend.
- `packages/shared`: contratos Zod-first compartilhados.
- `packages/schema-tools`: deriva formulários, validação e config do schema Drizzle.
- `apps/api`: auth, usuários, projetos e CRUD genérico.
- `apps/web`: login, seleção de projeto e `GeradorSistema`.
- `projects/<slug>`: schema, migrations, config e telas custom de cada projeto.

O banco `core` contém usuários, projetos, vínculos e refresh tokens. Cada projeto possui database físico `projeto_<id>`. O database é sempre derivado do access token; nunca aceite `projetoId` no payload de uma operação comum.

## 2. Ambiente

```bash
npm install --include=dev
cp .env.example .env
./deploy.sh   # deploy blue/green canônico — NUNCA docker compose up cru na raiz (ver §10)
```

Portas padrão no host por slot: blue web `5174`, API `3003`; green web `5175`, API `3004`; MySQL compartilhado `3308`. Dentro do compose: web `80`, API `3001`, MySQL `3306`.

Validação obrigatória antes de concluir qualquer alteração:

```bash
npm run typecheck
npm run lint
npm test
npm run build
git diff --check
```

## 3. Criar um componente UI

1. Procure um componente semelhante em `packages/ui/src/components` e reutilize contratos, tema e padrões de teste.
2. Defina props estritas e acessíveis; não use `any` nem transporte HTTP.
3. Implemente o menor componente composável possível.
4. Exporte explicitamente em `packages/ui/src/index.ts`.
5. Adicione teste em `packages/ui/src/components/__tests__` e demo executável em `projects/documentacao/screens`.
6. Rode teste, typecheck e build do pacote e do monorepo.

## 4. Evoluir um componente

- API pública exportada é compatibilidade obrigatória. Prefira props opcionais e defaults que preservem o comportamento anterior.
- Mudança incompatível exige decisão arquitetural registrada e versão major.
- Reproduza o problema em teste antes da correção.
- Não introduza dependência se MUI, React ou utilitário interno já resolverem.

## 5. Convenção de annotations

O `schema.ts` Drizzle é a fonte de verdade. Metadata visual fica em um mapa exportado `annotations`, porque colunas reconstruídas pelo Drizzle não preservam decorators de instância.

```ts
export const annotations = {
  produtos: {
    nome: { label: "Nome", fullWidth: true, maxLength: 150 },
    descricao: { label: "Descrição", type: "textarea" },
  },
} satisfies FormAnnotationsPorTabela
```

Chaves de tabela e campo devem corresponder ao export e à coluna do schema. Tipo não inferível precisa de `type` explícito. A config salva é validada contra o schema; campo inexistente deve ser rejeitado.

### 5.1 Auto-preenchimento de endereço por CEP (tarefa task-p18-1315)

Formulários gerados podem conter campos `mask: "cep"` ou `validator: "cep"` (enum de `packages/shared/src/field.ts` e `packages/schema-tools/src/form.ts`). Quando presentes, o `DynamicForm` dispara busca automática de endereço ao digitar 8 dígitos (com ou sem máscara — o valor é normalizado antes do disparo).

**Onde vive cada peça** (a UI continua sem HTTP — transporte é responsabilidade do consumidor):

- `packages/api-client/src/cep-client.ts`: `CepClient`/`createCepClient`/`buscarEnderecoPorCep` — consulta o serviço público ViaCEP (`https://viacep.com.br/ws/{cep}/json/`) sem autenticação e sem tocar no backend da plataforma. Contrato tipado `{ endereco, bairro, cidade, estado } | null`. `fetchImpl` é injetável para testes.
- `packages/ui/src/utils/cepLookup.ts`: lógica pura, sem React e sem rede — `normalizarCep`, `aplicarResultadoCep` e `inferirMapeamentoCep` (casamento campo→chave por nome/rótulo: logradouro/rua/endereço → `endereco`; bairro → `bairro`; cidade/município → `cidade`; uf/estado → `estado`). Campos `numero`, `observacoes` e `complemento` são **intocáveis** por regra.
- `packages/ui/src/components/DynamicForm.tsx`: props `cepLookup` (função injetada) e `cepFieldMapping` (opcional). Sem `cepLookup`, nenhum formulário dispara busca — comportamento anterior preservado (API pública compatível, props opcionais).
- `packages/ui/src/types.ts` (`GeradorSistemaRuntime.cepLookup`) → `GeradorSistema` repassa para `Cadastro` → `DynamicForm`.
- `apps/web/src/project/ProjectContext.tsx`: ponto de injeção — `createCepClient()` é criado uma única vez no provider e conectado ao runtime (`cepLookup: cepClient.buscarPorCep`).

**Como a injeção funciona:** o runtime (apps/web) injeta `cepLookup` no `GeradorSistemaRuntime`; `GeradorSistema` repassa para `Cadastro`/`DynamicForm`; o `DynamicForm` detecta campos com mask/validator `"cep"`, normaliza para 8 dígitos e chama a função injetada apenas quando há campo compatível — nenhum outro projeto/roteiro é afetado.

**Casos de borda (regras implementadas e testadas):**

- **CEP incompleto (< 8 dígitos):** não dispara requisição; campos permanecem vazios e editáveis.
- **CEP inexistente (ViaCEP real responde `{"erro": "true"}` STRING com HTTP 200; booleano legado também aceito), HTTP != 2xx ou falha de rede:** o `CepClient` retorna `null` sem lançar; o `DynamicForm` apenas ignora — submissão nunca é bloqueada.
- **Campo já preenchido (edição com dados prévios):** sobrescrita exige confirmação do usuário via diálogo MUI ("Manter valores" / "Sobrescrever"); sem confirmação, valores existentes são preservados.
- **Criação com campos vazios:** preenchimento direto, somente nos campos vazios.
- **Repetição do mesmo CEP:** não re-executa a busca enquanto o valor não muda.
- **Respostas fora de ordem:** contador de versão (`versaoCep`) garante que respostas antigas não sobrescrevam resultados mais recentes.
- **Placeholder de telefone (`"+55"`):** nunca conta como valor do usuário para fins de "campo vazio".

Ao evoluir: mantenha `CepClient` sem estado de projeto e sem auth; não mova HTTP para `packages/ui`; novos campos endereçáveis devem entrar em `inferirMapeamentoCep` (ou no `cepFieldMapping` explícito), jamais em `numero`/`observacoes`/`complemento`.

## 6. Criar ou evoluir um projeto

1. Crie `projects/<slug>/` como workspace package.
2. Adicione `schema.ts`, `drizzle.config.ts`, `migrations/`, `config.ts`, `screens/` e `src/index.ts`.
3. Gere e revise a migration SQL.
4. Registre schema/config nos registries da API e web.
5. O provisionamento segue: registro no core → `CREATE DATABASE projeto_<id>` → grant → migrations → config inicial. Em falha, compense registro e database.
6. A tela Usuários é sistêmica e injetada automaticamente; não a replique na config comum.
7. Teste isolamento com tokens de dois projetos.

Telas custom são React versionado e referenciadas na config apenas por `componentId`. Crie-as em `projects/<slug>/screens/` exportando `componentId` e `default`; a autodescoberta em build time (via `import.meta.glob`) registra automaticamente. Componentes de tela podem consumir data sources recebidos ou criados pelo api-client; nunca chamam `fetch` diretamente.

## 7. Autenticação e autorização

- Login emite refresh global e lista de projetos.
- Selecionar projeto emite access token curto com `{ sub, projetoId, perfil }`.
- `ProjectScopeGuard` revalida usuário, projeto e pivot a cada request.
- Leitura: todos os perfis. Escrita comum: conforme decorator da rota. Operações globais: admin no projeto `biblioteca-global`.
- Remover usuário globalmente significa desativar e remover vínculos; nunca apagar fisicamente.
- Senha usa argon2id e nunca aparece em resposta ou log.

## 8. API e erros

Controllers validam DTO e chamam services; services contêm regras; repositories contêm SQL. Erros devem usar o formato compartilhado e status coerentes: validação 400, auth 401, autorização 403, ausência 404, conflito 409.

O CRUD genérico aceita somente resources derivados do schema e exclui nomes reservados. Toda escrita passa pelo Zod derivado.

## 9. Testes

- Unitários: regras puras, componentes e guards.
- Funcionais: Nest real + MySQL real.
- Ponta a ponta: login, seleção, CRUD, troca de projeto, logout e persistência.
- Segurança obrigatória: resource fora da whitelist, token ausente, isolamento entre databases, body com `projetoId` e revogação imediata do vínculo.

Teste que cria dados deve limpar seus resíduos mesmo se falhar. Nunca declare conclusão com teste ou build vermelho.

## 10. Containers e CI

**Deploy blue/green:** a stack só sobe pelo protocolo oficial (`deploy.sh` → `projects/gerenteagentes/scripts/deploy-blue-green.sh`). Desde o incidente de 22/12/2026 as portas de cor da raiz exigem variáveis obrigatórias sem default (`API_HOST_PORT`/`MOTOR_HOST_PORT`/`WEB_HOST_PORT`) e identidade de cor (`COMPOSE_COLOR`); um `docker compose up` cru falha com erro intencional. Protocolo completo (vars, preflight M2, `--reclaim`, vigilância M3): [`docs/PROTOCOLO-DEPLOY-BLUE-GREEN.md`](./docs/PROTOCOLO-DEPLOY-BLUE-GREEN.md) · registro do incidente: [`docs/INCIDENTE-2026-12-22-DEPLOY-PARALELO.md`](./docs/INCIDENTE-2026-12-22-DEPLOY-PARALELO.md).

O compose sobe MySQL, API e web. A API aplica migrations e seed idempotente antes de iniciar. O nginx do web encaminha `/api` para a API e serve fallback SPA. A CI executa typecheck, lint, migrations/seed em MySQL, testes, builds e builds Docker.

Segredos ficam em `.env` local ou GitHub Secrets. Nunca commitar `.env`, tokens, hashes reutilizáveis ou chaves.

**Pass-through do classificador de intenção e da trava de agente (HelpDesk):** o slot green interpola o `docker-compose.yml` da RAIZ — não o `infra/docker/compose.biblioteca.yaml`. Realidade verificada no pós-deploy do batch e5b44186 (2026-12-21): o compose da RAIZ **não contém nenhuma variável `HELPDESK_*`** — nem no estado atual nem em qualquer versão do histórico git (`git log --all -S HELPDESK -- docker-compose.yml` vazio). O `.env` da raiz define `HELPDESK_OPENCLAW_AGENT_ID=biblioteca-global` (linha 133), mas o compose raiz não tem `env_file:` nem interpolação para essas chaves e o `.dockerignore` exclui `.env`, então o `ConfigModule` (`apps/api/src/app.module.ts`, `envFilePath: [".env", ...]`) não a recupera dentro do container: a API green roda com `agenteRestrito=""` (`apps/api/src/modules/helpdesk/helpdesk.service.ts` ~1295) e a trava da tarefa 1326 fica **silenciosamente inativa** — risco de desativação silenciosa da classe do incidente de identidade (task 1316). O passo manual na seção `environment:` do serviço `api` do compose raiz é obrigatório para **quatro** variáveis: `HELPDESK_OPENCLAW_AGENT_ID=biblioteca-global` (trava, tarefa 1326), `HELPDESK_CLASSIFIER_URL`, `HELPDESK_CLASSIFIER_MODEL` e `HELPDESK_CLASSIFIER_TIMEOUT_MS`. (O compose infra já traz as quatro linhas, mas não é o arquivo lido pelo slot green.) Enquanto as envs do classificador estão ausentes no container, o comportamento efetivo em produção é o veredito `desligado` — sem task farm. A subtarefa 2 desta tarefa corretiva torna o pass-through permanente no compose raiz, dispensando o passo manual. Decisão registrada na tarefa helpdesk-classificador-desligado-1: URL vazia = veredito **`desligado`** (zero HTTP, service NÃO cria draft — comportamento pré-1258) ≠ **`indisponivel`** (URL configurada com falha transiente ⇒ conservador: cria draft + métrica classifier_indisponivel).

## 11. Versionamento e publicação

A v2 usa o escopo novo `@biblioteca-global/*`; o pacote legado `@alexandretorqueti/biblioteca-global-ui` permanece intacto. SemVer é obrigatório. O workflow de publicação apenas prepara e valida o pacote: publicar no registro e criar tag requer ordem explícita do Alexandre.

## 12. Protocolo para agentes

1. Ler `INFRA.md`, este manual, `POC_DEFINICOES.md`, memória e estado do git.
2. Inspecionar a implementação real; checklist e memória podem estar atrasados.
3. Localizar o padrão mais próximo e preservar API pública.
4. Definir o menor conjunto de arquivos e riscos de compatibilidade.
5. Implementar sem tocar em outros projetos nem em configuração do OpenClaw.
6. Validar testes, build, diff e ambiente proporcionalmente ao risco.
7. Registrar decisões e problemas novos em `memory/` e `MEMORY.md`.
8. Nunca publicar pacote sem autorização explícita.
