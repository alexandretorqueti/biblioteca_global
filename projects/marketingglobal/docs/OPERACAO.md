# OPERACAO.md — Runbook da stack STANDALONE do Marketing Global

> **Escopo:** subir, operar, atualizar, proteger e recuperar a stack do
> Marketing Global fora do ambiente de dev do monorepo — no ServerIA ou em
> qualquer host com Docker.
> **Requisitos cobertos:** REQ-NF-006 (responsivo/pt-BR já entregue no painel),
> REQ-NF-008 (backup diário + restore testado), REQ-NF-009 (zero telemetria
> externa / egress controlado).
> **Arquivos:** `docker-compose.standalone.yml` (raiz do repo),
> `.env.standalone.example`, `infra/docker/standalone/*` e
> `projects/marketingglobal/scripts/` (backup/restore).

---

## 1. Arquitetura da stack

Um único `docker compose` sobe sete serviços, sem bind-mount do repositório e
sem depender de estado de dev (motor-v3, gerenteagentes, RabbitMQ, SSH):

| Serviço      | Imagem / build                                  | Papel                                                                 | Porta (host)                    |
| ------------ | ----------------------------------------------- | --------------------------------------------------------------------- | ------------------------------- |
| `mysql`      | `mysql:8`                                       | Schema `core` + database do projeto (`projeto_<id>`)                  | `127.0.0.1:3408`                |
| `minio`      | `minio/minio`                                   | Object storage (artes, vídeos, `peca/rev_N`)                          | `127.0.0.1:9100`                |
| `minio-init` | `minio/mc`                                      | Cria o bucket e habilita versionamento (one-shot)                     | —                               |
| `bootstrap`  | `apps/api/Dockerfile`                           | Provisiona core + projeto + admin + database + migrations (one-shot)  | —                               |
| `api`        | `apps/api/Dockerfile`                           | API NestJS (regras, jobs, publicação)                                 | `3103`                          |
| `web`        | `apps/web/Dockerfile`                           | Painel React servido por nginx (proxy `/api/` → `api:3001`)           | `5274`                          |
| `backup`     | `projects/marketingglobal/scripts/Dockerfile.backup` | Backup diário + teste de restore encadeado                      | —                               |

**Volumes nomeados** (persistem entre `up/down`, somem só com `down -v`):

- `mysql-data` — dados do MySQL;
- `minio-data` — objetos do bucket;
- `standalone-state` — `ids.env` (database resolvido) + senha inicial do admin.

**Redes:**

- `backend` (`internal: true`, sem gateway) — mysql, minio, minio-init,
  bootstrap, api e backup. Nenhum desses containers tem rota para a internet.
- `frontend` (bridge) — api e web. É a única saída de rede, usada pela API
  para falar com providers (LLM/imagem/vídeo/TTS/YouTube) e pelo nginx para
  receber o tráfego publicado.

**Labels** (em todos os serviços): `com.global.marketingglobal.stack=standalone`,
`com.global.marketingglobal.managed-by=docker-compose` e
`com.global.marketingglobal.component=<serviço>` — use para filtrar
`docker ps --filter label=com.global.marketingglobal.component=api`.

**Ordem de subida garantida por `depends_on`:**

```
mysql(healthy) → bootstrap(completo) → api(healthy) → web(healthy)
minio(healthy) → minio-init(completo) ┘
mysql + minio + bootstrap + minio-init → backup
```

> O `bootstrap` é **idempotente**: roda em todo `up`, não duplica projeto,
> usuário nem database, e **nunca sobrescreve** a senha do admin já existente.

> **Escopo single-project:** a stack sobe o Marketing Global. A API roda sem
> `MYSQL_ROOT_PASSWORD` (menor privilégio), então criar **novos projetos**
> pela UI não é suportado aqui — provisionamento de projeto novo continua no
> fluxo de dev/plataforma. O `bootstrap` cobre o único projeto desta stack.

---

## 2. Pré-requisitos no ServerIA

| Item            | Requisito                                                                 |
| --------------- | ------------------------------------------------------------------------- |
| Docker Engine   | 24+ com Compose v2 (`docker compose version` ≥ 2.20)                      |
| Recursos        | 2 vCPU / 4 GB RAM mínimo; 4 vCPU / 8 GB recomendado para gerar vídeo      |
| Disco           | 20 GB livres (`/var/lib/docker`) + espaço para `BACKUP_HOST_DIR`          |
| Portas livres   | `5274` (web), `3103` (api), `3408` (mysql, loopback), `9100` (minio, loopback) |
| Acesso          | usuário no grupo `docker`; checkout do repositório no host                |
| Node/npm no host| **não necessário** — tudo roda em container                               |
| Fuso            | `TZ=America/Sao_Paulo` no `.env`                                          |

Checkout e conferência:

```bash
cd /caminho/para/biblioteca-global        # checkout limpo, branch da entrega
docker compose version                    # v2.20+
```

> Depois de criar e preencher o `.env` (§3.1), valide sintaxe e interpolação
> **sem** subir nada — é o primeiro teste a rodar após qualquer edição:
>
> ```bash
> docker compose -f docker-compose.standalone.yml config --quiet && echo "compose OK"
> ```

---

## 3. Primeiro boot (volumes vazios)

### 3.1 Criar o `.env` e gerar os segredos

```bash
cp .env.standalone.example .env
```

Gere os valores e cole no `.env` (não reutilize segredos de dev):

```bash
# 4 chaves de criptografia (32 bytes em HEX = 64 caracteres)
for k in CPF_ENCRYPTION_KEY DB_CREDENTIALS_ENCRYPTION_KEY \
         COFRE_ENCRYPTION_KEY VITRINE_INTEGRACOES_ENCRYPTION_KEY; do
  printf '%s=%s\n' "$k" "$(openssl rand -hex 32)"
done

# tokens de serviço
printf 'JWT_SECRET=%s\n'        "$(openssl rand -base64 48 | tr -d '\n')"
printf 'AUTH_CODE_SECRET=%s\n'  "$(openssl rand -base64 48 | tr -d '\n')"
printf 'PROVISION_TOKEN=%s\n'   "$(openssl rand -base64 48 | tr -d '\n')"
printf 'LIBRARY_REALTIME_EVENTS_TOKEN=%s\n' "$(openssl rand -base64 48 | tr -d '\n')"

# senhas de infraestrutura
printf 'MYSQL_ROOT_PASSWORD=%s\n'   "$(openssl rand -base64 24 | tr -d '\n')"
printf 'MYSQL_PASSWORD=%s\n'        "$(openssl rand -base64 24 | tr -d '\n')"
printf 'MINIO_ROOT_PASSWORD=%s\n'   "$(openssl rand -base64 24 | tr -d '\n')"
```

Regras:

- `CPF_/DB_CREDENTIALS_/COFRE_/VITRINE_..._KEY` **precisam** ter 64 caracteres
  hex; perder essas chaves = perder os dados cifrados (cofre, credenciais).
  Guarde cópia em gerenciador de segredos **fora** do servidor.
- `COFRE_ENCRYPTION_KEY_ANTERIOR` fica **vazia** no primeiro boot (só existe
  durante rotação — §7).
- `STANDALONE_ADMIN_PASSWORD` pode ficar vazio: o bootstrap gera uma senha
  aleatória e grava em `/data/standalone/admin-password.txt` (volume
  `standalone-state`, modo 0600). Nada de senha em log.
- Providers de IA/vídeo/TTS **não** entram no `.env`: são cadastrados na tela
  **Configurações → Provedores & Modelos** (credenciais cifradas no cofre).

### 3.2 Subir

```bash
docker compose -f docker-compose.standalone.yml up -d --build
```

Acompanhe o bootstrap (primeira subida: build + migrations, ~3–8 min):

```bash
docker compose -f docker-compose.standalone.yml logs -f bootstrap
# esperado no fim:
# [standalone-bootstrap] core migrado (database core)
# [standalone-bootstrap] projeto marketingglobal garantido (id N)
# [standalone-bootstrap] admin "alexandre" criado (id 1)
# [standalone-bootstrap] migrations do projeto_N aplicadas (...)
# [standalone-bootstrap] bootstrap concluído
```

Status esperado (leva ~2 min após o bootstrap):

```bash
docker compose -f docker-compose.standalone.yml ps
# mysql, minio, api, web, backup → healthy (backup fica "starting" até o
# primeiro ciclo terminar; ver healthcheck com start_period de 10 min)
```

### 3.3 Senha do admin

```bash
# se STANDALONE_ADMIN_PASSWORD foi definida no .env, use-a;
# senão, leia a senha gerada:
docker compose -f docker-compose.standalone.yml exec api \
  cat /data/standalone/admin-password.txt
```

Guarde a senha no gerenciador e apague o arquivo do volume (opcional):

```bash
docker compose -f docker-compose.standalone.yml exec api \
  sh -c 'rm -f /data/standalone/admin-password.txt'
```

### 3.4 Primeiro acesso

- Painel: `http://<host-do-serveria>:5274`
- Login: usuário `alexandre` (ou `STANDALONE_ADMIN_USERNAME`) + senha acima.
- O painel abre em pt-BR, mobile-first (REQ-NF-006); em desktop usa a mesma
  navegação com sidebar.

---

## 4. Verificação de aceite (checklist da stack)

Rode na ordem; cada item tem resultado esperado.

```bash
DC="docker compose -f docker-compose.standalone.yml"
# exporta as variáveis do .env para os comandos mysql abaixo
set -a; . ./.env; set +a

# 1) todos os serviços de longa duração healthy
$DC ps --format 'table {{.Service}}\t{{.Status}}'

# 2) API responde (401 = auth ativa, API viva)
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3103/api/auth/me   # 401

# 3) painel responde e o proxy /api/ está ligado à API
curl -s http://127.0.0.1:5274/health                                        # ok
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5274/api/auth/me  # 401

# 4) projeto provisionado no core e database do projeto
$DC exec -T mysql mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e \
  "SELECT id, slug, db_database FROM core.projetos WHERE slug='marketingglobal'"
# N | marketingglobal | projeto_N

# 5) migrations do projeto aplicadas
$DC exec -T mysql mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e \
  "SELECT COUNT(*) FROM projeto_N.__drizzle_migrations"      # > 0

# 6) backup do primeiro ciclo presente e íntegro
ls -d data/backups-marketingglobal/marketingglobal-* | tail -1
cat "$(ls -d data/backups-marketingglobal/marketingglobal-* | tail -1)/metadados.json"
$DC exec backup cat /data/backups-marketingglobal/logs/restore.log | tail -3
# esperado: {"nivel":"info", ... "restore OK ..."}
```

### 4.1 Fluxo núcleo: brief → geração → pronta

Pré-requisito: **um provedor de imagem configurado** (tela Provedores &
Modelos) e saldo/cota no provider. Sem provedor, o job vai para `falho` — o
que também é um resultado válido de fumaça (a fila não trava).

1. **Brief**: menu **Briefs** → `Novo` → objetivo `atrair`, formato `arte`,
   canal `YouTube`, prazo; salvar (nasce `rascunho`).
2. **Aprovar**: na lista, `Aprovar` — o sistema cria o job (`fila`).
3. **Geração**: menu **Produção** — job passa a `gerando` e depois `pronta`
   (arte + legenda + custo registrado) ou `falho` (com motivo).
4. **Conferir**: abrir a peça → `rev 1`, custo, provider/modelo usados,
   preview da arte.
5. **Aprovação**: menu **Aprovação** → aprovar a peça (`pronta → em_revisão →
   aprovada`). Só depois disso ela pode ser agendada/publicada.

Via API (equivalente aos passos 1–4, sem UI):

```bash
BASE=http://127.0.0.1:3103/api

# 1) login → refreshToken + lista de projetos (o login NÃO devolve accessToken)
LOGIN=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"identifier":"alexandre","identifierType":"username","password":"SUA_SENHA","consentimentoAceito":true}')
echo "$LOGIN" | python3 -m json.tool | head -20
REFRESH=$(echo "$LOGIN" | python3 -c 'import json,sys; print(json.load(sys.stdin)["refreshToken"])')
PROJETO_ID=$(echo "$LOGIN" | python3 -c 'import json,sys; print(json.load(sys.stdin)["projetos"][0]["id"])')

# 2) selecionar o projeto → accessToken com escopo
TOKEN=$(curl -s -X POST "$BASE/auth/select-project" \
  -H "Authorization: Bearer $REFRESH" -H 'Content-Type: application/json' \
  -d "{\"projetoId\":$PROJETO_ID}" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["accessToken"])')

# 3) ler os recursos do Marketing Global
for R in briefs jobs pecas; do
  curl -s -H "Authorization: Bearer $TOKEN" "$BASE/marketingglobal/$R?page=1&pageSize=5" \
    | python3 -c "import json,sys; d=json.load(sys.stdin); print('$R', d.get('total','?'))"
done
```

> O access token é emitido **por projeto** (`select-project`); o refresh token
> do login não abre as rotas de CRUD. Contas criadas após 2026-09-01 exigem
> `consentimentoAceito: true` no login (política de privacidade) — o painel
> envia isso pela tela de login.

---

## 5. Operação do dia a dia

```bash
DC="docker compose -f docker-compose.standalone.yml"

$DC ps                       # status + saúde
$DC logs -f api              # log da API (jobs, providers)
$DC logs -f backup           # ciclos de backup/restore
$DC logs --tail=200 bootstrap
$DC restart api              # reinício sem recriar volumes
$DC up -d                    # aplica mudanças de .env (recria containers)
$DC stop                     # para tudo mantendo volumes
$DC down                     # remove containers/rede, MANTÉM volumes
$DC down -v                  # DESTRUTIVO: apaga mysql-data/minio-data
```

- **Onde ficam as coisas:** banco em `mysql-data`; objetos em `minio-data`;
  backups em `$BACKUP_HOST_DIR` (default `./data/backups-marketingglobal`).
- **Logs de aplicação** são `stdout` (docker logs). Logs de backup/restore são
  arquivos JSON-lines no diretório do backup (`logs/backup.log`,
  `logs/restore.log`) + `logs/restore-latest.txt`.
- **Consumo:** `docker stats --no-stream`; disco: `df -h /var/lib/docker`.
- **Não** edite `docker-compose.standalone.yml` no servidor sem commitar; o
  próximo `git pull` sobrescreve.

---

## 6. Upgrade

```bash
cd /caminho/para/biblioteca-global

# 1) backup manual ANTES de qualquer upgrade (garantia de rollback de dados)
docker compose -f docker-compose.standalone.yml run --rm backup \
  backup-marketingglobal.sh

# 2) congele as imagens atuais (rollback rápido de código)
docker tag marketingglobal-standalone-api:local  marketingglobal-api:previous
docker tag marketingglobal-standalone-web:local  marketingglobal-web:previous
docker tag marketingglobal-standalone-backup:local marketingglobal-backup:previous

# 3) atualize o código e reconstrua
git pull
docker compose -f docker-compose.standalone.yml build

# 4) rode o bootstrap (aplica migrations novas de core e do projeto)
docker compose -f docker-compose.standalone.yml run --rm bootstrap

# 5) suba e verifique
docker compose -f docker-compose.standalone.yml up -d
docker compose -f docker-compose.standalone.yml ps
curl -s http://127.0.0.1:5274/health
```

**Rollback de código** (sem tocar em dados):

```bash
docker tag marketingglobal-api:previous marketingglobal-standalone-api:local
docker tag marketingglobal-web:previous marketingglobal-standalone-web:local
docker compose -f docker-compose.standalone.yml up -d --no-build
```

> Migrations são somente-avanço (drizzle). Rollback de código com schema novo
> pode falhar: nesse caso, restaure o backup do passo 1 (§8.3).

---

## 7. Rotação de segredos

### 7.1 `JWT_SECRET` / `AUTH_CODE_SECRET` (invalida sessões)

1. Gere novo valor: `openssl rand -base64 48 | tr -d '\n'`.
2. Atualize no `.env` e rode `docker compose -f docker-compose.standalone.yml up -d api`.
3. Todos os usuários precisam logar de novo (esperado). Códigos de acesso
   pendentes expiram.

### 7.2 `COFRE_ENCRYPTION_KEY` (sem perder cifras antigas)

O cofre lê a chave a cada operação; a janela de rotação usa
`COFRE_ENCRYPTION_KEY_ANTERIOR`:

1. `NOVA=$(openssl rand -hex 32)`.
2. No `.env`: `COFRE_ENCRYPTION_KEY_ANTERIOR=<valor atual>` e
   `COFRE_ENCRYPTION_KEY=$NOVA`.
3. `docker compose -f docker-compose.standalone.yml up -d api`.
4. Abra cada credencial no cofre (tela Provedores & Modelos / Contas) e salve
   novamente — a leitura com a chave nova re-cifra e incrementa `versao`.
5. Confirme que nada mais depende da chave antiga e **remova**
   `COFRE_ENCRYPTION_KEY_ANTERIOR` do `.env`; `up -d api` de novo.

> Mesmo procedimento para `CPF_ENCRYPTION_KEY`, `DB_CREDENTIALS_ENCRYPTION_KEY`
> e `VITRINE_INTEGRACOES_ENCRYPTION_KEY` **não** têm janela dupla — só gire
> com plano de re-cadastro dos dados cifrados correspondentes.

### 7.3 Senha do MySQL / MinIO

```bash
# MySQL: altere no servidor primeiro, depois no .env
docker compose -f docker-compose.standalone.yml exec mysql \
  mysql -uroot -p'<senha-atual>' -e "ALTER USER 'root'@'%' IDENTIFIED BY '<nova>'; ALTER USER 'biblioteca'@'%' IDENTIFIED BY '<nova-app>';"
# atualize MYSQL_ROOT_PASSWORD / MYSQL_PASSWORD no .env
docker compose -f docker-compose.standalone.yml up -d
```

MinIO: troque `MINIO_ROOT_PASSWORD` no `.env`, `up -d minio` e reaplique o
bucket (`up -d minio-init`) e o backup (`restart backup`) — as credenciais do
backup vêm do mesmo `.env`.

### 7.4 Senha do admin

Recupere o acesso pela tela de login (código por e-mail, se SMTP configurado)
ou recrie o hash:

```bash
docker compose -f docker-compose.standalone.yml run --rm bootstrap   # NÃO altera senha existente
```

Se precisar forçar nova senha, use a UI autenticado (troca de senha) ou, em
último caso, `STANDALONE_ADMIN_PASSWORD` **antes** do primeiro boot — depois
disso o bootstrap preserva a senha atual por segurança.

---

## 8. Backup e restore (REQ-NF-008)

### 8.1 Rotina automática

O serviço `backup` roda o ciclo **na subida** e a cada
`BACKUP_INTERVAL_SECONDS` (default `86400` = diário):

1. `mysqldump` do database do projeto (`projeto_<id>`, resolvido pelo
   bootstrap) → `db-<db>-<timestamp>.sql.gz`;
2. mirror do bucket MinIO → `assets.tar.gz` + `assets-manifest.txt` (sha256);
3. `metadados.json` (contagens por tabela, tamanhos, driver, bucket);
4. **restore de validação** em scratch (`<db>_RESTORE_TEST` + diretório
   temporário): confere gzip, contagens e sha256 e **descarta o scratch**;
5. retenção: `BACKUP_RETENTION_DIARIO` (7) diários + `BACKUP_RETENTION_SEMANAL`
   (4) semanais.

Destino: `$BACKUP_HOST_DIR` no host (default
`./data/backups-marketingglobal/marketingglobal-<timestamp>/`). O teste de
restore pode falhar sem derrubar o container — o resultado fica em
`logs/restore.log` / `logs/restore-latest.txt`; o healthcheck do serviço exige
que exista ao menos um diretório de backup.

Ajuste a janela (ex.: 02:00 local) com um intervalo em segundos — ex. 6 h:
`BACKUP_INTERVAL_SECONDS=21600`, seguido de `up -d backup`.

### 8.2 Backup manual (antes de upgrade, mudança de schema etc.)

```bash
docker compose -f docker-compose.standalone.yml run --rm backup \
  backup-marketingglobal.sh
ls -dt data/backups-marketingglobal/marketingglobal-* | head -1
```

### 8.3 Restore de verdade (procedimento)

```bash
DC="docker compose -f docker-compose.standalone.yml"
BK="$(ls -dt data/backups-marketingglobal/marketingglobal-* | head -1)"   # ou escolha um

# 0) pare quem escreve (web/api/backup); mysql/minio ficam de pé
$DC stop web api backup

# 1) segurança: dump do estado atual (para voltar atrás se precisar)
$DC run --rm backup backup-marketingglobal.sh

# 2) banco — o dump usa --databases e recria o schema do projeto
gunzip -c "$BK"/db-*.sql.gz | $DC exec -T mysql \
  mysql -uroot -p'<MYSQL_ROOT_PASSWORD>'
# (o dump traz CREATE DATABASE/USE do projeto_<id>; nada de digitar o nome)

# 3) assets — extraia o tar do bucket e espelhe de volta no MinIO
#    (roda no container `backup`, que já tem mc + credenciais do .env)
TMP=$(mktemp -d)
tar -xzf "$BK"/assets.tar.gz -C "$TMP"
$DC run --rm -v "$TMP":/restore:ro --entrypoint sh backup -c \
  'mc alias set local http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" &&
   mc mirror --overwrite /restore local/"$STORAGE_S3_BUCKET"'
rm -rf "$TMP"

# 4) suba de novo e valide
$DC up -d
curl -s http://127.0.0.1:5274/health
$DC exec -T mysql mysql -uroot -p'<MYSQL_ROOT_PASSWORD>' -N -e \
  "SELECT COUNT(*) FROM projeto_<id>.pecas"     # compare com metadados.json
```

> O serviço `backup` já roda na rede interna com as credenciais do MinIO no
> ambiente; por isso o mirror usa `$DC run ... backup` em vez de um
> `docker run minio/mc` solto (que não herdaria essas variáveis).
> Para testar o restore **sem** tocar em produção, use o próprio serviço:
> `$DC run --rm backup restore-marketingglobal.sh` (restaura em scratch e
> descarta; é o mesmo teste do ciclo diário).

### 8.4 RPO/RTO

- **RPO** ≈ `BACKUP_INTERVAL_SECONDS` (default 24 h). Para reduzir, diminua o
  intervalo e/ou copie `$BACKUP_HOST_DIR` para storage externo (rsync/rclone
  agendado no host) — fora do escopo do container.
- **RTO** estimado: 10–30 min (restore do dump + mirror de assets + subida).

---

## 9. Telemetria zero e allowlist de egresso (REQ-NF-009)

### 9.1 Política

- O painel **não** carrega SDK de analytics/telemetria: sem Sentry, GA/GTM,
  PostHog, Segment, Mixpanel, Datadog, New Relic; `apps/web/index.html` não
  referencia CDN/fontes externas (favicon inline, `lang="pt-BR"`). Todo tráfego
  do navegador é same-origin para `/api/`.
- O backend só faz chamadas de saída **por ação do usuário**: providers de
  IA/imagem/vídeo/TTS, YouTube, SMTP e (opcional) S3 externo. Nada de
  "phone home", crash report ou update-check.
- `mysql`, `minio`, `minio-init`, `bootstrap` e `backup` estão na rede
  `backend` (`internal: true`) — **sem gateway**: não alcançam a internet por
  construção. Só `api` e `web` estão na rede `frontend`.

### 9.2 Allowlist (destinos esperados)

| Origem        | Destino                                                        | Quando                         |
| ------------- | -------------------------------------------------------------- | ------------------------------ |
| build         | `registry-1.docker.io`, `auth.docker.io`, `production.cloudflare.docker.com` | build das imagens |
| build         | `registry.npmjs.org`                                           | `npm ci` no build              |
| `api`         | providers cadastrados (OpenAI, Anthropic, Google, fal, Replicate, ElevenLabs…) | geração de conteúdo |
| `api`         | `oauth2.googleapis.com`, `www.googleapis.com`, `youtube.googleapis.com` | OAuth/publicação YouTube |
| `api`         | SMTP configurado                                               | código de acesso               |
| `api`         | `api.mercadopago.com` (se PSP habilitado)                      | billing                        |
| `web`         | nenhum (só responde; não inicia conexões)                      | —                              |

### 9.3 Verificação de egresso

```bash
DC="docker compose -f docker-compose.standalone.yml"

# backend NÃO deve alcançar a internet (esperado: bloqueado)
$DC exec -T mysql bash -c \
  "timeout 3 bash -c '</dev/tcp/1.1.1.1/443' && echo ABERTO || echo BLOQUEADO"

# api alcança (esperado: aberto) — é a única saída necessária
$DC exec -T api node -e \
  "fetch('https://api.openai.com/v1/models').then(r=>console.log('ABERTO',r.status)).catch(e=>console.log('FALHA',e.message))"
```

Auditoria de 24 h (comprova ausência de tráfego inesperado):

```bash
# no host, captura todo o tráfego das bridges da stack
sudo timeout 86400 tcpdump -ni any -l 'net 172.16.0.0/12 and not port 3306 and not port 9000' \
  > /var/log/marketingglobal-egress-$(date +%F).log
# depois: agrupe por destino e confira contra a allowlist
awk '{print $5}' /var/log/marketingglobal-egress-*.log | cut -d. -f1-4 | sort | uniq -c | sort -rn | head
```

Enforcement adicional (opcional, no host): bloqueie egresso do container web e
restrinja a API via firewall de borda (OPNsense/pfSense) com aliases de FQDN
dos providers. Regra de exemplo para o web (descubra o IP com
`docker inspect`):

```bash
WEB_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' \
  marketingglobal-standalone-web | awk '{print $1}')
sudo iptables -I DOCKER-USER -s "$WEB_IP" ! -d 172.16.0.0/12 -j REJECT
```

> Regras por IP/FQDN quebram quando o provider troca de faixa — prefira o
> firewall de borda com aliases e revise a cada upgrade. O bloqueio do `web`
> acima é seguro (o painel não inicia conexões externas).

---

## 10. Troubleshooting

| Sintoma | Causa provável | Ação |
| --- | --- | --- |
| `bootstrap` sai com `ER_ACCESS_DENIED` | `MYSQL_PASSWORD`/`MYSQL_ROOT_PASSWORD` divergentes entre `.env` e volume já inicializado | Em volume novo, corrija o `.env` e `down -v` (destrutivo). Em produção, altere a senha no MySQL e no `.env` (§7.3) |
| `bootstrap` falha em `connect ECONNREFUSED` | MySQL ainda subindo | `restart bootstrap`; o entrypoint já tenta 60× com 3 s |
| `api` unhealthy, log `MARKETINGGLOBAL_DATABASE ausente` | volume `standalone-state` vazio (bootstrap não concluiu) | `logs bootstrap`, corrija e `up -d` |
| `api` unhealthy, log `EADDRINUSE`/crash | porta 3001 ocupada por outro processo no container | recrie o container: `up -d --force-recreate api` |
| `web` responde 502 em `/api/` | API unhealthy ou fora da rede `frontend` | `ps`, `logs api`, `docker network inspect marketingglobal-standalone_frontend` |
| `web` healthy mas painel em branco | build do web desatualizado após `git pull` | `build web && up -d web` |
| `backup` reinicia em loop | `BACKUP_DB_NAME` vazio e `ids.env` ausente | `up -d bootstrap` e `restart backup` |
| `backup` log `mysqldump falhou` | credenciais do dump erradas | confira `BACKUP_DB_USER/PASSWORD` (default root/`MYSQL_ROOT_PASSWORD`) |
| `restore.log` com `FAIL` de contagem | backup antigo/incompleto ou schema mudou entre backup e restore | rode backup manual novo; se persistir, investigue `metadados.json` |
| `restore` falha ao criar scratch | usuário do dump sem privilégio global | use `BACKUP_DB_USER=root` (default) e `BACKUP_DB_PASSWORD=$MYSQL_ROOT_PASSWORD` |
| healthcheck do `backup` nunca fica healthy | primeiro ciclo ainda rodando (dump grande) | aguarde `start_period` (10 min) ou aumente; confira `logs backup` |
| disco cheio | retenção + crescimento de mídia | reduza `BACKUP_RETENTION_*`, limpe `$BACKUP_HOST_DIR` antigos, expanda o volume |
| porta já em uso no host | outra stack usando 5274/3103/3408/9100 | ajuste `WEB_HOST_PORT`/`API_HOST_PORT`/`MYSQL_HOST_PORT`/`MINIO_HOST_PORT` |
| datas/horários errados nos logs | `TZ` não aplicado | `TZ=America/Sao_Paulo` no `.env` + `up -d` |
| logs de `TaskStatusPoller` com `ECONNREFUSED 127.0.0.1:3010` | motor-v3 não faz parte da stack standalone | esperado/ignorável; não afeta o Marketing Global |
| login retorna 429 | rate limit de auth (3/15 min por IP) | aguarde a janela ou ajuste `AUTH_RATE_LIMIT_*` |

Coleta rápida para suporte:

```bash
DC="docker compose -f docker-compose.standalone.yml"
$DC ps
$DC logs --tail=100 bootstrap api backup
$DC exec -T api cat /data/standalone/ids.env
curl -s http://127.0.0.1:5274/health && echo
```

---

## 11. Checklist de entrega da stack

- [ ] `docker compose -f docker-compose.standalone.yml config --quiet` sem erro
- [ ] `up -d --build` a partir de checkout limpo + `.env` sem volume prévio
- [ ] `mysql`, `minio`, `api`, `web` e `backup` healthy em `ps`
- [ ] `core.projetos` com `marketingglobal` e `db_database=projeto_<id>`
- [ ] login no painel em pt-BR (mobile e desktop) e fluxo brief → geração → pronta
- [ ] primeiro diretório de backup em `$BACKUP_HOST_DIR` com `metadados.json`
- [ ] `logs/restore.log` com restore de validação OK
- [ ] `mysql`/`minio` inacessíveis pela internet (portas em loopback; rede internal)
- [ ] `tcpdump` de auditoria sem destinos fora da allowlist
- [ ] senha do admin guardada e arquivo `admin-password.txt` removido
- [ ] backups copiados para storage externo (fora do servidor)
