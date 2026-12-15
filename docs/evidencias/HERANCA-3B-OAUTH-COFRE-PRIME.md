# Confirmação de Migração — Herança 14/12 (3b): OAuth client_secret cofre-first

**Data:** 15/12/2026 · **Subtarefa 7** (tarefa mg-casa-ui-sweeper-heranca-20261215, worktree 2181/a1)
**Escopo:** consumidor `YoutubeOAuthService` torna o cofre a fonte canônica do
`client_secret`, com fallback para env; boot nunca depende de segredo de OAuth.

## 1. O que foi implementado (código)

| Arquivo | Mudança |
|---|---|
| `apps/api/src/modules/youtube/youtube-tipos.ts` | Nova chave canônica `COFRE_CHAVE_CLIENT_SECRET = "youtube/oauth/client_secret"` e erro de domínio estático `ErroClientSecretAusente`. |
| `apps/api/src/modules/youtube/youtube-oauth.service.ts` | Método privado `resolverClientSecret(projetoId?)`: (a) chave canônica presente no cofre (escopo do projeto do fluxo) → usa cofre; (b) ausente → fallback `YOUTUBE_CLIENT_SECRET` via `env.youtubeClientSecretDefinido`; (c) ambos ausentes → `ErroClientSecretAusente` (só no fluxo de uso). Valor resolvido registrado na redação global. Aplicado na troca de code (`concluirAutorizacao`) e no refresh (`getValidAccessToken`). |
| `apps/api/src/config/env.service.ts` | Novo getter `youtubeClientSecretDefinido` (leitura sem throw). `youtubeClientSecret` permanece `required` (compatibilidade: sem a chave no cofre o env continua obrigatório). Boot não lê nenhuma das duas (getters por chamada). |
| `youtube-autoriza.controller.ts` / `youtube-callback.controller.ts` | `ErroClientSecretAusente` → HTTP 409 com mensagem estática (mesma classe de erro de configuração já usada para `ErroTransporteYoutube`). |
| Specs (`youtube-oauth.spec.ts`, `testador-conexao-youtube.spec.ts`) | Novo bloco «client_secret cofre-first (migração herança 14/12, 3b)» cobrindo os specs (a)/(b)/(c) + regressão do testador de conexão. Fixtures de env espelham o getter booleano. |

`client_id` e `redirect_url` permanecem no env (não são segredo), conforme escopo.

## 2. Critérios de aceite — evidências

| Critério | Evidência | Resultado |
|---|---|---|
| Resolve do cofre quando a chave existe | spec `(a) cofre presente` + `(b) refresh também é cofre-first` + testador «refresh preventivo usa o secret do cofre» | ✅ |
| Cai para env quando não existe | spec `(b) cofre ausente: fallback para env` + testador «sem chave no cofre: fallback env» | ✅ |
| Boot não quebra em cofre-only / env-only / ambos | getters `required()` lidos por chamada; novo bloco de spec instancia o service sem tocar segredo; suíte completa verde | ✅ |
| Erro claro só ao tentar OAuth sem nenhuma fonte | spec `(c) ambos ausentes` (callback → `ConflictException`, zero chamada de rede; consumo → `ErroClientSecretAusente`) | ✅ |
| `npm run build` verde | `npm run build` → exit 0 | ✅ |
| `npm run test` verde | `npm run test` → exit 0: **414 arquivos, 6474 passed / 18 skipped** | ✅ |
| Specs existentes de youtube-oauth/uploader intactos | `npx vitest run apps/api/src/modules/youtube/__tests__/` → **5 arquivos, 121 passed**; cofre → 45 passed | ✅ |
| Lint | `eslint` nos 7 arquivos alterados: único erro é `_corpo` unused em `youtube-autoriza.controller.ts:137`, **pré-existente na base** (confirmado via `git stash`) | ✅ |

## 3. Confirmação final de migração (pré-requisito do descomissionamento)

Itens do critério final da subtarefa:

1. **Secret no cofre** — ⚠️ **PENDENTE (operação externa, fora deste worktree)**:
   o valor real do `client_secret` deve ser gravado no cofre do slot ativo sob a
   chave `youtube/oauth/client_secret` (escopo do projeto alvo; em produção o
   resolvedor do cofre mapeia projetoId → banco `projeto_<id>`, então a gravação
   usa o `CofreService.colocar(projetoId, "youtube/oauth/client_secret", <valor>)`
   via rota admin de cofre existente). Sem isso o consumidor cai no fallback de
   env e o comportamento é o de antes — sem regressão, mas a migração não está
   completa.
2. **Consumidor cofre-first** — ✅ implementado e coberto por spec (seção 1/2).
3. **`.env.standalone` intacto (checksum)** — ⚠️ **FORA DO ESCOPDO DESTE WORKTREE**:
   o arquivo real vive no host (slot ativo, criado em 11/12); este worktree não o
   contém (apenas `.env.standalone.example` versionado). A verificação de
   checksum/integridade é operação externa no host — a task a executa antes do
   descomissionamento e **não apaga** o arquivo sem decisão do Alexandre.

**Conclusão:** o descomissionamento do standalone fica **desbloqueado para
decisão do Alexandre somente após** (1) gravação do secret no cofre do slot
ativo e (3) checksum do `.env.standalone` registrado no host. O código que
consome cofre-first está pronto, testado e sem regressão.

## 4. Comandos executados (validação)

```
npx vitest run apps/api/src/modules/youtube/__tests__/   → 5 files, 121 passed
npx vitest run apps/api/src/modules/cofre                → 4 files, 45 passed
npm run build                                            → exit 0
npm run test                                             → exit 0 (414 files, 6474 passed | 18 skipped)
npx eslint <7 arquivos alterados>                        → 1 erro pré-existente (_corpo), confirmado via git stash
```
