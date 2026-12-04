# Ambiente de Testes por Funcionalidade (GF17)

> Implementado na task-p2-1176 (04/12, branch `base-desenvolvimento`).
> Design: `FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md` §7 (decisão D10 — sob demanda) e R5 (**nunca** tocar blue/green).
> Código: `motor-v3/src/features/ambiente-teste-{plan,exec,reconciler}.ts` + `scripts/ambiente-teste.sh` (+ `scripts/lib/http-wait.sh`).

## 1. O que é

Um ambiente efêmero da **feat de uma funcionalidade** (`feat/<slug>`, em_andamento):
compose project dedicado `biblioteca-test-<slug>`, com portas próprias (faixa
3200–3299), volumes prefixados pelo projeto e MySQL **compartilhado** — sem
migrations no boot e **sem Motor** (entrypoint da imagem API substituído para
rodar só o NestJS). Sobe sob demanda via API do motor, registra a URL na
entidade (`funcionalidades.ambiente_teste_url`) — visível no Mapa de agentes —
e é derrubado manualmente ou automaticamente quando a funcionalidade vira
`concluida` (carência de N dias) ou excede a vida máxima.

Garantia central (R5): todo comando docker emitido usa exclusivamente
`-p biblioteca-test-<slug>`; portas de produção (blue/green 3010/3011, web,
MySQL, RabbitMQ, Console…) estão em `RESERVADAS_PROD` e jamais são alocadas.
Validado em staging 04/12: produção `docker ps` e `blue-green-state` idênticos
antes/depois (§ 7).

## 2. Como usar

### API (canônico)

| Operação | Endpoint | Semântica |
|---|---|---|
| Subir | `POST /api/motor/funcionalidade/:id/ambiente` | claim + disparo assíncrono no host → `status=subindo` |
| Status | `GET /api/motor/funcionalidade/:id/ambiente` | **consolida** lendo o estado remoto (subindo→ativo+url; falha→erro com diagnóstico em `progresso`) |
| Derrubar | `DELETE /api/motor/funcionalidade/:id/ambiente` | teardown manual → limpa colunas da entidade |

- `400` com `motivo` para recusas (`flag_desligada`, `ambiente_ja_ativo`,
  `funcionalidade_nao_em_andamento`, `sem_porta_livre`, `limite_ambientes`,
  `branch_nao_resolvivel`, ...); `404` só para funcionalidade inexistente ou
  sem ambiente (GET/DELETE quando não há nada).
- A URL só é persistida/retornada **após reconciliação** (GET status ou ciclo
  do reconciliador) — o `up` é assíncrono por design (build pode levar minutos).

### Script no host (operação manual / emergencial)

```bash
bash projects/gerenteagentes/scripts/ambiente-teste.sh up <slug> <repoRoot> <portaApi> <portaFront> <mysqlHost> <mysqlPort>
bash projects/gerenteagentes/scripts/ambiente-teste.sh down <slug>
```

`down` é idempotente e escopado: só remove containers/volumes do projeto
`biblioteca-test-<slug>`, o worktree e a pasta do ambiente. Nunca aceita
`AMBIENTE_TESTE_ROOT` dentro do checkout do repositório.

## 3. Ciclo de vida e guardas

1. **Plano** (`ambiente-teste-plan.ts`): pares de portas API/front em
   BASE_PORT..RANGE_MAX (default 3200–3299), pulando `RESERVADAS_PROD` e portas
   já em uso por outros ambientes (fonte: o próprio banco — sem SSH). Slug
   sanitizado (`^[a-z0-9][a-z0-9_-]{0,46}$`); limite `MAX_ATIVOS` de ambientes.
   `RESERVADAS_PROD` (hardcoded, imune a config): `3003, 3004, 3010, 3011,
   3306, 3308, 5174, 5175, 6280, 8080, 8084`.
2. **Claim** (transação com `FOR UPDATE`): flag → funcionalidade existe e está
   `em_andamento` → sem ambiente em voo → `feat/<slug>` resolvível → portas
   livres → grava `subindo` + portas + projeto + commit. Re-claim permitido a
   partir de `erro` (retry é só repetir o POST).
3. **Up no host** (`ambiente-teste.sh`): worktree destacado em
   `AMBIENTE_TESTE_ROOT/<slug>/src` no SHA da feat; `npm ci` do worktree quando
   o host tem npm (ServerIA não tem — segue com aviso; a instalação e a
   validação do código acontecem **dentro do build das imagens**, que é o gate
   real); copia o `.env` do repo para a pasta do ambiente (segredos do compose
   por interpolação `${VAR}`); `docker compose -p biblioteca-test-<slug> build`
   e `up -d` com healthchecks (API: `/api/auth/me` < 500 — 401 esperado;
   front: `/health` == `ok`), wait via `lib/http-wait.sh`.
4. **Consolidação**: `GET status` (ou o reconciliador) lê o arquivo remoto
   `/tmp/biblioteca-global-amb-<slug>-up.status` (`success`/`failed:<rc>`, com
   tail do log em caso de falha) e promove para `ativo` + URL, ou `erro`.
5. **Teardown**: manual (DELETE) ou automático (§ 4). `down -v
   --remove-orphans` + limpeza de resíduos do próprio projeto + `rm -rf` da
   pasta do ambiente; coluna de status/portas/url limpas.

## 4. Reconciliador (automático)

Ciclo periódico no boot do motor (`MOTOR_AMBIENTE_TESTE_RECONCILER_INTERVAL_MS`,
default 300 s; claim `project:<slug>:ambiente-teste-reconciler`; barreira:
nunca derruba o motor). Com a flag desligada é no-op estruturado **sem nenhum
SELECT/chamada**. Por linha de candidato:

| Condição | Ação |
|---|---|
| funcionalidade `concluida`, sem prazo | registra carência: `ambiente_teste_teardown_apos = agora + GRACE_DAYS` (default 2 dias) → `carencia_definida` |
| prazo de carência/vida vencido, ambiente `ativo` | teardown automático (`motivo: concluida_carencia` / `prazo_maximo`) |
| ambiente vivo há > MAX_AGE_DAYS (default 7, desde `updated_at`) | renova prazo para `agora + GRACE_DAYS`... se já vencido no mesmo ciclo, derruba na hora (`prazo_maximo_definido`) |
| `subindo`/`derrubando` órfão há > OP_TIMEOUT (default 20 min) | reconcilia pelo estado remoto (worker morto não prende o estado) → `orfao_reconciliado` |
| projeto sem linha candidata mas com pasta no host | limpeza de resíduo |

Idempotência: o UPDATE de carência tem `WHERE teardown_apos IS NULL` — ciclos
repetidos **nunca empurram o prazo**.

## 5. Variáveis de ambiente

| Variável | Default | Função |
|---|---|---|
| `MOTOR_AMBIENTE_TESTE_ENABLED` | — | **flag de governança** em `motor_configuracoes` (chave `MOTOR_AMBIENTE_TESTE_ENABLED`, leitura a cada operação via `createGovernanceFlagResolver`; desligada = 400 e zero I/O) |
| `MOTOR_AMBIENTE_TESTE_BASE_PORT` | `3200` | primeira porta da faixa |
| `MOTOR_AMBIENTE_TESTE_RANGE_MAX` | `3299` | última porta da faixa |
| `MOTOR_AMBIENTE_TESTE_URL_HOST` | `host.docker.internal` | host da URL registrada |
| `MOTOR_AMBIENTE_TESTE_MAX_ATIVOS` | `3` | teto de ambientes simultâneos |
| `MOTOR_AMBIENTE_TESTE_GRACE_DAYS` | `2` | carência após `concluida` antes do teardown |
| `MOTOR_AMBIENTE_TESTE_MAX_AGE_DAYS` | `7` | vida máxima do ambiente (renovável) |
| `MOTOR_AMBIENTE_TESTE_OP_TIMEOUT_MS` | `1200000` (20 min) | janela antes de tratar `subindo`/`derrubando` como órfão |
| `MOTOR_AMBIENTE_TESTE_RECONCILER_INTERVAL_MS` | `300000` | período do reconciliador |
| `MOTOR_AMBIENTE_TESTE_SCRIPT` | `projects/gerenteagentes/scripts/ambiente-teste.sh` | caminho do script no host |
| `MOTOR_AMBIENTE_TESTE_MYSQL_HOST` / `_PORT` | `host.docker.internal` / `3308` | MySQL compartilhado visto de dentro do container da API do ambiente |
| `DEPLOY_REPO_HOST` | `/home/alexandre/codigofonte/biblioteca-global` | repoRoot no host |
| `AMBIENTE_TESTE_ROOT` (host) | `$HOME/ambientede` | raiz dos worktrees/pastas de ambiente |
| `MOTOR_DEPLOY_SSH_TARGET` / `_IDENTITY` / `_TIMEOUT_MS` | padrão do deploy | mesmo túnel SSH do blue/green |

## 6. Troubleshooting

- **`400 flag_desligada`** — a flag governa tudo; ligue em `motor_configuracoes`
  (`MOTOR_AMBIENTE_TESTE_ENABLED=true`) sem reiniciar o motor.
- **`400 ambiente_ja_ativo` com nada rodando** — linha presa em `subindo`
  (worker/script morto antes de gravar estado). Chame `GET status`: a
  reconciliação lê o arquivo remoto e resolve (`erro` quando `failed:*`); ou
  aguarde o OP_TIMEOUT do reconciliador. Depois disso o POST re-claima.
- **API unhealthy no up** — quase sempre env: a API exige as variáveis
  `required()` do `EnvService` (MYSQL_*, JWT_SECRET, AUTH_CODE_SECRET,
  PROVISION_TOKEN, FORJADOR_TOKEN, PSP_*, TENANT_INGEST_TOKEN, VITRINE_*).
  O compose gerado espelha o whitelist do `compose.biblioteca.yaml` de
  produção e interpola do `.env` do repoRoot — **o repo precisa de `.env`
  completo** (a imagem NUNCA carrega `.env`: `.dockerignore` o exclui).
  Diagnóstico: `GET status` → `progresso` traz o tail do log remoto
  (`/tmp/biblioteca-global-amb-<slug>-up.log`).
- **`sem_porta_livre`** — faixa ocupada por outros ambientes/resíduos; liberte
  com `down` do slug dono ou amplie `BASE_PORT`/`RANGE_MAX` (o plano jamais
  toca `RESERVADAS_PROD`: 3003/3004/3010/3011/3306/3308/5174/5175/6280/8080/8084).
- **`npm: comando não encontrado` no host** — esperado na ServerIA (só
  docker/git); desde a validação 04/12 o script trata como aviso e o build das
  imagens (que roda `npm ci` interno) é o gate.
- **Resíduo após crash** — `bash scripts/ambiente-teste.sh down <slug>` no
  host: escopado ao projeto, idempotente, remove pasta + worktree + volumes.
- **Porta em uso por outro processo no host** — o plano checa o banco, não o
  host; o script falha cedo no `ss` e o `up` retorna erro com a porta.

## 7. Validação ponta a ponta (subtarefa 7, 04/12)

**Automação** — `motor-v3/test/gf17-ambiente-teste-e2e.test.ts`: git real +
script real + stubs stateful de docker/ss/curl + pool stateful + reconciliador
real. Cobre: subida completa (plan→script→ativo+url), derrubada manual,
`concluida→carência→teardown` via reconciliador (prazo idempotente), e o
snapshot "produção intocada" — a lista de comandos docker emitidos contém
**exclusivamente** `biblioteca-test-*` e nenhuma porta/estado blue/green é
referenciada. Verde: 55 testes nas suítes GF17 (plan/script/exec/reconciler/
3×e2e) com as correções desta subtarefa.

**Staging real** (host ServerIA, repo clone scratch, MySQL scratch
`gf17_validacao_s1789`, flag ligada):
- `POST subir` → `subindo` (claim, portas 3200/3201, projeto
  `biblioteca-test-gf17-staging-0412`, commit da feat) → build real das
  imagens → `GET status` → **`ativo`** com
  `url=http://host.docker.internal:3201/` persistida na entidade.
- HTTP: front `3201 → 200` (HTML pt-BR), API `3200 /api/auth/me → 401`
  (contract do healthcheck).
- Produção intocada: 18 containers `Up` idênticos antes/depois (nomes),
  `blue-green-state` inalterado (`active=blue`), blue api/web sem restart
  (mesmo `StartedAt`), portas de produção intactas; ambiente com volumes e
  worktree próprios.
- `DELETE derrubar` → containers 0, volumes 0, pasta/worktree removidos,
  portas 3200/3201 **liberadas**, colunas da entidade limpas, produção igual.
- Falhas reais também validadas: sem `.env` no repo → API crasha → healthcheck
  reprova → script faz teardown escopado do próprio projeto → `GET status`
  reporta `erro` com diagnóstico do log remoto (caminho de retry re-claim ok).

Correções estruturais descobertas pela validação (esta subtarefa):
1. `npm ci` do worktree exigia npm no host → guarda `command -v npm` com
   fallback para o gate do build de imagens (hosts ServerIA não têm node).
2. Whitelist de env do compose gerado estava incompleta vs `EnvService`
   (API não bootava) → espelhado o conjunto REQUIRED do
   `compose.biblioteca.yaml` de produção (PSP_*, TENANT_INGEST_TOKEN,
   VITRINE_*).
