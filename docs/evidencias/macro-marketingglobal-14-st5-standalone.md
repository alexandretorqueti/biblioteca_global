# Evidência — macro #11 / tarefa 14 / subtarefa 5: stack standalone + runbook

**Data:** 2026-12-07
**Workspace:** `worktrees/macro-marketingglobal-14/1897/a1`
**Escopo:** `docker-compose.standalone.yml`, `.env.standalone.example`,
`infra/docker/standalone/*`, `projects/marketingglobal/docs/OPERACAO.md`.

## 1. Entregue

| Arquivo | Papel |
| --- | --- |
| `docker-compose.standalone.yml` | Stack completa (mysql, minio, minio-init, bootstrap, api, web, backup) com healthchecks, volumes nomeados, rede interna + rede de saída, labels, `depends_on` por condição |
| `.env.standalone.example` | Contrato completo de variáveis (82 referências no compose; 79 chaves + 3 passadas como `$$` para shell interno), com instruções de geração de segredos |
| `infra/docker/standalone/bootstrap-marketingglobal.ts` | Bootstrap idempotente: core migrations → projeto `marketingglobal` (upsert por slug, config gerada de `config.ts` + `schema.ts`) → admin + vínculo → database `projeto_<id>` + grants + migrations do projeto → `/data/standalone/ids.env` |
| `infra/docker/standalone/bootstrap-entrypoint.sh` | Espera MySQL (60×3 s) e executa o bootstrap com o `tsx` da própria imagem |
| `infra/docker/standalone/api-entrypoint.sh` | Resolve `ids.env`, aplica migrations de core e do projeto com retry, inicia a API — sem motor-v3/gerenteagentes |
| `infra/docker/standalone/backup-entrypoint.sh` | Resolve `BACKUP_DB_NAME` a partir do `ids.env` e delega ao CMD da imagem de backup (agendador diário) |
| `projects/marketingglobal/docs/OPERACAO.md` | Runbook: pré-requisitos, boot, aceite, operação, upgrade/rollback, rotação de segredos, backup/restore, telemetria/egress, troubleshooting, checklist |
| `.env.example` | +2 linhas apontando para o exemplo/runbook standalone (descoberta) |
| `.dockerignore` | `data`/`backups` fora do contexto de build (bind do backup não infla o build) |

## 2. Decisões de projeto

1. **Bootstrap direcionado, não `database/seed.ts`.** O seed provisiona os 10
   projetos descobertos em `projects/*/config.ts`; a stack standalone não deve
   depender das migrations/estado de outros projetos (ex.: `projeto_640` do
   gerenteagentes). O bootstrap garante só core + marketingglobal.
2. **ID do projeto resolvido em runtime.** `marketingglobal` tem id canônico
   8709 no dev, mas em volume vazio o auto-increment começa em 1. O bootstrap
   grava `MARKETINGGLOBAL_DATABASE`/`BACKUP_DB_NAME` em `ids.env`, consumido
   pela API e pelo backup — nada de `projeto_8709` hardcoded.
3. **Sem estado de dev.** Nada de bind-mount do repositório, `MOTOR_*` embutido,
   `network: host` no build ou SSH. O entrypoint da API é um wrapper próprio.
4. **Rede:** `backend` com `internal: true` (mysql, minio, bootstrap, backup,
   api) — sem gateway para a internet; `frontend` (bridge) só api/web, por onde
   sai o tráfego para providers. Evidência arquitetural do REQ-NF-009.
5. **Backup usa `root` no dump/restore.** O restore de validação cria/descarta
   `<db>_RESTORE_TEST`, o que exige privilégio global; o container está em rede
   interna e a senha vem do `.env`. Documentado no runbook (§8, §10).
6. **Senha do admin:** gerada quando `STANDALONE_ADMIN_PASSWORD` está vazio,
   gravada em `/data/standalone/admin-password.txt` (0600). Bootstrap nunca
   sobrescreve senha existente.

## 3. Validações executadas neste ambiente

> Ambiente de execução **sem Docker** (`command -v docker` → vazio), então a
> subida real da stack não pôde ser executada aqui (ver §5).

### 3.1 Sintaxe/estrutura do compose

```
$ node -e "yaml.parse(compose,{merge:true})"
services: mysql, minio, minio-init, bootstrap, api, web, backup
networks: {"backend":{"internal":true},"frontend":null}
volumes: mysql-data, minio-data, standalone-state
api.build: apps/api/Dockerfile | api.image: marketingglobal-standalone-api:local
api.env keys: 67 (merge dos anchors mysql+storage)
api.depends_on: mysql(healthy), bootstrap(completed), minio(healthy), minio-init(completed)
backup.entrypoint: ["/bin/sh","/opt/standalone/backup-entrypoint.sh"]
```

Validador de integridade (depends_on/redes/volumes/labels/healthcheck/restart):
**0 erros** (única ocorrência sinalizada foi o bind `${BACKUP_HOST_DIR...}`,
falso positivo do validador).

### 3.2 Cobertura do `.env.standalone.example`

```
vars no compose: 82 | definidas no exemplo: 79
FALTANDO: nenhuma
no exemplo sem uso direto no compose: (nenhuma)
```
(82 = 79 + `$$MINIO_ROOT_USER`, `$$MINIO_ROOT_PASSWORD`, `$$STORAGE_S3_BUCKET`
expandidos pelo shell dentro do container.)

### 3.3 Shell scripts

```
$ sh -n infra/docker/standalone/*.sh
OK api-entrypoint.sh
OK backup-entrypoint.sh
OK bootstrap-entrypoint.sh
```

Comportamento dos wrappers:

```
$ STANDALONE_STATE_FILE=.../ids.env MYSQL_ROOT_PASSWORD=s3nh4 \
    sh backup-entrypoint.sh sh -c 'echo $BACKUP_DB_NAME $BACKUP_DB_USER'
projeto_42 root

$ STANDALONE_STATE_FILE=.../nao-existe sh backup-entrypoint.sh true
[standalone-backup] BACKUP_DB_NAME ausente — rode o serviço bootstrap
exit=1

$ STANDALONE_STATE_FILE=.../ids.env sh backup-entrypoint.sh true
[standalone-backup] BACKUP_DB_PASSWORD/MYSQL_ROOT_PASSWORD ausentes
exit=1

$ MYSQL_PORT=59998 BOOTSTRAP_DB_MAX_ATTEMPTS=2 sh bootstrap-entrypoint.sh
[standalone-bootstrap] aguardando MySQL (tentativa 1/2)...
[standalone-bootstrap] MySQL indisponível após 2 tentativas
exit=1
```

### 3.4 Typecheck do bootstrap

```
$ npx tsc --noEmit --strict --module esnext --moduleResolution bundler ... \
    infra/docker/standalone/bootstrap-marketingglobal.ts
(sem erros)
```

### 3.5 Bootstrap carrega e falha apenas na conexão (sem MySQL)

```
$ MYSQL_HOST=127.0.0.1 MYSQL_PORT=59999 ... npx tsx infra/docker/standalone/bootstrap-marketingglobal.ts
[standalone-bootstrap] FALHOU: Error: connect ECONNREFUSED 127.0.0.1:59999
    at main (.../bootstrap-marketingglobal.ts:231)
```
Prova que o grafo de imports (drizzle, argon2, schema-tools, shared, database)
resolve dentro do contexto do repo; a única falha é ausência de servidor MySQL.

### 3.6 Geração da config do projeto (etapa 2 do bootstrap)

```
$ npx tsx -e "... montarConfigInicial(config.ts, schema.ts ...)"
app: Marketing Global
grupos: 10 | telas: 25
parse final OK
```
Mesma chamada usada pelo bootstrap: `geradorSistemaConfigSchema.parse(
montarConfigInicial(base, coletarTabelas(schema), coletarAnnotations(schema)))`.

## 4. Mapa de aceite

| Critério da subtarefa | Status | Evidência |
| --- | --- | --- |
| Compose sobe api, web, mysql, backup, healthchecks, volumes, rede interna, labels | Entregue | §3.1 |
| Um comando, sem estado de dev | Entregue | `docker-compose.standalone.yml` (sem host network/bind-mount/motor) + entrypoints próprios |
| `.env.example` completo e versionado | Entregue | `.env.standalone.example` §3.2 (não ignorado pelo `.gitignore`) |
| Backup no compose com agendamento diário configurável | Entregue | serviço `backup`, `BACKUP_INTERVAL_SECONDS` (default 86400) |
| Runbook cobre boot, upgrade, backup, restore, segredos, egress | Entregue | `OPERACAO.md` §3–§10 |
| `up` do zero com volumes vazios | **Não executado aqui** | sem Docker no ambiente (§5) |

## 5. O que falta rodar no host com Docker (gate/ServerIA)

```bash
cd <worktree>
cp .env.standalone.example .env
# preencher segredos (OPERACAO.md §3.1)
docker compose -f docker-compose.standalone.yml config --quiet
docker compose -f docker-compose.standalone.yml up -d --build
docker compose -f docker-compose.standalone.yml ps        # todos healthy
docker compose -f docker-compose.standalone.yml logs bootstrap | tail -5
curl -s http://127.0.0.1:5274/health                      # ok
docker compose -f docker-compose.standalone.yml exec api cat /data/standalone/ids.env
ls -d data/backups-marketingglobal/marketingglobal-*      # primeiro ciclo
docker compose -f docker-compose.standalone.yml exec backup tail -3 /data/backups-marketingglobal/logs/restore.log
```

Smoke do fluxo núcleo: `OPERACAO.md` §4.1 (requer provedor de imagem
configurado na tela Provedores & Modelos).

## 6. Observações / riscos

- `mysql:8`, `minio/*` são tags móveis (`latest`/`8`): o build não é
  reprodutível byte a byte. Para produção, fixar digest após o primeiro boot
  validado (registrado como melhoria, fora do escopo desta subtarefa).
- O `TaskStatusPoller` do gerenteagentes continua ativo na API e loga
  `ECONNREFUSED 127.0.0.1:3010` (motor-v3 ausente) — ruído esperado,
  documentado no troubleshooting.
- O primeiro build da API é pesado (`npm ci` do monorepo inteiro + tsc do
  motor-v3 herdado do Dockerfile existente). Não foi alterado nesta subtarefa
  para não conflitar com o escopo de build da plataforma.
