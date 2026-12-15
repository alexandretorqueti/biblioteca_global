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
  assets-manifest.txt                 sha256 + bytes por artefato do diretório
                                      do backup (dump/assets/metadados)
  assets-manifest-inner.txt           sha256 + bytes por arquivo DENTRO do
                                      pacote de assets (usado pelo teste de
                                      restore — subtarefa 3)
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
| `RESTORE_LOG_DIR` | `<BACKUP_DIR>/logs` | Destino do log de operação do restore (`restore.log` + `restore-latest.txt`) |
| `RESTORE_DB_NAME` | `<banco>_RESTORE_TEST` | Database scratch do restore (nunca o de produção) |

## Retenção

- **Diária:** mantém os `BACKUP_RETENTION_DIARIO` mais recentes.
- **Semanal:** mantém o mais recente de cada uma das `BACKUP_RETENTION_SEMANAL`
  semanas ISO mais recentes.
- **Garantia:** o expurgo NUNCA remove o backup mais recente do destino.

## Guard anti-dump-vazio (herança 15/12 — bug do healthcheck cego)

Os dumps do standalone podiam sair com ~20 B (header gzip vazio) porque o
healthcheck do serviço era **cego**: `test -n "$(ls -A destino)"` aprovava
qualquer arquivo, vazio ou não. Correções (versão de 2026-12-15):

1. **`backup-marketingglobal.sh`** valida o dump antes de publicar: bytes
   >= `BACKUP_MIN_DUMP_BYTES` (default 512), conteúdo descomprimido não-vazio
   e presença de `CREATE TABLE|INSERT INTO`. Dump inválido ⇒ FAIL explícito
   no log, `exit 1` e marcação `dumpFalho: true` no `metadados.json`; o RUN_DIR
   incompleto é removido (backup vazio nunca é publicado como válido).
2. **`backup-healthcheck.sh`** (script versionado, bind-mount no compose):
   reprova se o backup mais recente tem dump ausente/vazio/corrompido
   (`gzip -t`), `dumpFalho: true`, dump velho
   (`BACKUP_MAX_DUMP_AGE_SECONDS`, default 7200000 = 3 dias), ou se não há
   `restore-latest.txt` com `RESTORE_OK` recente
   (`RESTORE_MAX_REPORT_AGE_SECONDS`, default 172800 = 2 dias) ou mais velho
   que o dump. Aprova imprimindo `BACKUP_HEALTHCHECK_OK`.
3. O `healthcheck` do serviço `backup` no `docker-compose.yml` raiz passou a
   executar o script acima — não basta existir arquivo no destino.

Demonstração cego-vs-novo + cenário negativo de dump vazio: cenário 4 de
`test-backup-smoke.sh` (marcadores `HEALTHCHECK_CEGO_APROVA_E_NOVO_REPROVA_OK`,
`HEALTHCHECK_APROVA_COM_RESTORE_OK_OK`, `HEALTHCHECK_SEM_RELATORIO_REPROVA_OK`).

## Teste de restore automatizado (subtarefa 3 — encadeado no ciclo diário)

`projects/marketingglobal/scripts/restore-marketingglobal.sh` restaura o
backup mais recente (ou `--backup-dir DIR`) em **scratch** — database
`<banco>_RESTORE_TEST` e diretório temporário de assets — **nunca em
produção**. Valida:

1. integridade física (gzip -t em dump e pacote de assets);
2. contagem de linhas **por tabela** contra o `metadados.json` gravado pelo
   backup (divergência ⇒ FAIL com diagnóstico tabela a tabela);
3. sha256+bytes de cada arquivo do pacote contra o
   `assets-manifest-inner.txt` (backups antigos sem o manifest interno caem
   no fallback de manifest externo, com aviso no log);
4. descarte obrigatório do scratch (database de teste removido, stage de
   assets removido).

O resultado é persistido em `logs/restore.log` (JSON por linha, no destino
`RESTORE_LOG_DIR`, default `<BACKUP_DIR>/logs`) e em
`restore-latest.txt` (relatório texto com timestamp UTC). Saída no stdout:
`RESTORE_OK ...` ou FAIL com exit ≠ 0.

```bash
# do host (mesmas credenciais/convenções do backup):
bash projects/marketingglobal/scripts/restore-marketingglobal.sh
# backup específico, só assets, ou teste negativo de corrupção:
bash projects/marketingglobal/scripts/restore-marketingglobal.sh --backup-dir <DIR> --skip-db
bash projects/marketingglobal/scripts/restore-marketingglobal.sh --negative
```

**Encadeamento diário:** o CMD do serviço `backup` executa, a cada ciclo,
`backup → restore-validação → descarte do scratch`. Falha de restore não
derruba o container; o FAIL fica registrado no log de operação e a tentativa
seguinte acontece no próximo ciclo.

**Teste negativo:** `--negative` corrompe artificialmente uma CÓPIA do dump
(o original nunca é tocado) e exige que o restore detecte e sinalize FAIL —
cobertura automatizada em `projects/marketingglobal/scripts/test-restore-smoke.sh`.

```bash
bash projects/marketingglobal/scripts/test-restore-smoke.sh
# esperado: RESTORE_POSITIVO_OK, LOG_E_RELATORIO_OK, NEGATIVE_DETECTADO_OK,
#           MANIFEST_ADULTERADO_FAIL_OK, SMOKE_RESTORE_OK
```

## Teste de restore manual (obrigatório após cada restore real; recomendado mensal)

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
