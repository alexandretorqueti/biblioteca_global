# Operação de Backup — Marketing Global (REQ-NF-008)

> Macro #11, tarefa "Endurecimento operacional: backups, telemetria zero e
> standalone", subtarefa 2. Fonte de verdade do script:
> `projects/marketingglobal/scripts/backup-marketingglobal.sh`.

## O que é backup

Um diretório por execução em `$BACKUP_DIR` (default
`./backups/marketingglobal`, bind-mount `./data/backups-marketingglobal` no
host):

```
marketingglobal-<YYYYmmdd-HHMMSS>/
  db-<database>-<timestamp>.sql.gz    dump lógico (mysqldump --single-transaction
                                      --quick --routines, gzip -9)
  assets.tar.gz                       pacote tar dos assets do object storage
                                      (layout do driver local: blobs/ + .meta/;
                                      no driver s3: mirror do bucket
                                      marketing-global — artefatos peca/rev_N
                                      e asset/)
  metadados.json                      timestamp ISO, banco, driver, contagem de
                                      linhas por tabela, tamanhos (dump/assets/
                                      banco)
  assets-manifest.txt                 sha256 + bytes por artefato
  logs/backup.log                     log estruturado (JSON por linha)
```

## Agendamento (compose standalone)

O serviço `backup` do `docker-compose.yml` (imagem
`projects/marketingglobal/scripts/Dockerfile.backup` — mysql:8 + mc) roda um
loop de `BACKUP_INTERVAL_SECONDS` (default 86400 = 24h): executa o backup na
subida do container e a cada intervalo. Falha não derruba o container — a
tentativa seguinte acontece no ciclo seguinte (log em `logs/backup.log` e
saída `BACKUP_OK`/erro no stdout do container).

Subir junto da stack:

```bash
set -a && . ./.env && set +a
docker compose up -d backup
```

## Configuração (somente .env — nada sensível no repositório)

| Variável | Default | Descrição |
|---|---|---|
| `BACKUP_DB_NAME` | — (obrigatório) | Database do projeto (ex.: `projeto_<id>`; ver `core.projetos.db_database` do slug `marketingglobal`) |
| `BACKUP_DB_USER` / `BACKUP_DB_PASSWORD` | `MYSQL_USER` / `MYSQL_PASSWORD` | Credenciais do dump (pode ser usuário exclusivo de backup) |
| `BACKUP_DIR` | `/data/backups-marketingglobal` (container) | Destino dos backups |
| `BACKUP_HOST_DIR` | `./data/backups-marketingglobal` | Bind-mount no host |
| `BACKUP_RETENTION_DIARIO` | `7` | Backups diários mantidos |
| `BACKUP_RETENTION_SEMANAL` | `4` | Semanas ISO semanais mantidas (1 backup por semana) |
| `BACKUP_GZIP` | `1` | Compacta dump e pacote de assets |
| `BACKUP_STORAGE_DRIVER` | `STORAGE_DRIVER` | `local` (bind-mount) ou `s3` (mc mirror) |
| `BACKUP_INTERVAL_SECONDS` | `86400` | Ciclo do agendador |

## Retenção

- **Diária:** mantém os `BACKUP_RETENTION_DIARIO` mais recentes.
- **Semanal:** mantém o mais recente de cada uma das `BACKUP_RETENTION_SEMANAL`
  semanas ISO mais recentes.
- **Garantia:** o expurgo NUNCA remove o backup mais recente do destino.

## Teste de restore (obrigatório após cada restore real; recomendado mensal)

```bash
# 1. Banco: restaurar o dump em database de teste
gunzip -c backups/marketingglobal/marketingglobal-<ts>/db-*.sql.gz \
  | mysql -h 127.0.0.1 -P 3308 -u root -p projeto_restore_teste

# 2. Conferir contagens contra metadados.json do backup
#    (jq -r '.tabelas[] | "\(.tabela) \(.linhas)"' metadados.json)

# 3. Assets: desempacotar e conferir checksums do manifest
cd backups/marketingglobal/marketingglobal-<ts>
sha256sum -c <(awk 'NR>1 && $2!="assets-manifest.txt"{print $1"  "$2}' assets-manifest.txt)
mkdir -p /tmp/restore-assets && tar -tzf assets.tar.gz | head   # listar
tar -xzf assets.tar.gz -C /tmp/restore-assets                    # extrair

# 4. Limpar o database de teste
mysql -h 127.0.0.1 -P 3308 -u root -p -e "DROP DATABASE projeto_restore_teste"
```

## Teste de fumaça do script (sem MySQL real)

`projects/marketingglobal/scripts/test-backup-smoke.sh` executa o script com
shims de `mysql`/`mysqldump` e valida: artefatos obrigatórios, metadados com
contagens, manifest sha256 verificável, gzip íntegro e as duas fases de
retenção (diária e semanal, com preservação do mais recente).

```bash
bash projects/marketingglobal/scripts/test-backup-smoke.sh
# esperado: CHECKSUM_OK, GZIP_OK, RETENCAO_SEMANAL_OK, RETENCAO_DIARIA_OK, TUDO_OK
```

## Execução manual (host)

```bash
set -a && . ./.env && set +a
BACKUP_DB_NAME=projeto_<id> BACKUP_DB_EXEC_CONTAINER=biblioteca-global-mysql \
  BACKUP_DIR=./data/backups-marketingglobal \
  bash projects/marketingglobal/scripts/backup-marketingglobal.sh
```
