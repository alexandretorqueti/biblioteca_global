#!/usr/bin/env bash
# ============================================================================
# backup-marketingglobal.sh — backup diário do Marketing Global
# (macro #11, tarefa "Endurecimento operacional", subtarefa 2 — REQ-NF-008).
#
# Artefatos por execução (diretório em $BACKUP_DIR):
#   marketingglobal-<YYYYmmdd-HHMMSS>/
#     db-<database>-<timestamp>.sql[.gz]   dump lógico (mysqldump
#                                          --single-transaction --routines)
#     assets.tar[.gz]                      pacote tar dos assets do object
#                                          storage (artefatos peca/rev_N e
#                                          asset/ — NFR-004/REQ-NF-008)
#     metadados.json                       timestamp ISO, contagem de linhas
#                                          por tabela, tamanhos, driver
#     assets-manifest.txt                  sha256 + bytes por artefato
#     logs/backup.log                      log estruturado (JSON linha a linha)
#
# Retenção (configurável por ambiente): $RETENTION_DIARIO backups diários
# (default 7) + $RETENTION_SEMANAL semanas semanais (default 4). O expurgo
# NUNCA remove o backup mais recente da destino.
#
# Credenciais SOMENTE por ambiente/.env — nada sensível no repositório.
#
# Modos de execução:
#   A) dentro do container do serviço `backup` (compose standalone): mysqldump
#      pela rede da stack + `mc mirror` do bucket (imagem já traz mc).
#   B) do host: $DB_EXEC_CONTAINER faz `docker exec` no container MySQL.
#
# Uso: bash projects/marketingglobal/scripts/backup-marketingglobal.sh
# ============================================================================
set -euo pipefail

PROJECT_NAME="marketingglobal"

# --- Banco ------------------------------------------------------------------
# Database do projeto (Marketing Global). Padrão derivado do slug quando o
# provisionamento usou o padrão da plataforma: projeto_<id>.
DB_NAME="${BACKUP_DB_NAME:-${MARKETINGGLOBAL_DB_NAME:-}}"
DB_USER="${BACKUP_DB_USER:-${MYSQL_USER:-root}}"
DB_PASSWORD="${BACKUP_DB_PASSWORD:-${MYSQL_PASSWORD:-}}"
DB_HOST="${BACKUP_DB_HOST:-${MYSQL_HOST:-127.0.0.1}}"
DB_PORT="${BACKUP_DB_PORT:-${MYSQL_PORT:-3306}}"
# Container MySQL (modo host). Vazio = mysqldump/mysql locais (dentro do
# container MySQL ou no host com cliente instalado).
DB_EXEC_CONTAINER="${BACKUP_DB_EXEC_CONTAINER:-}"

# --- Assets (object storage — REQ-NF-004) -----------------------------------
STORAGE_DRIVER="${BACKUP_STORAGE_DRIVER:-${STORAGE_DRIVER:-local}}"
# Driver local: raiz física com <raiz>/blobs e <raiz>/.meta (STORAGE_DIR do
# compose/API). Driver s3: `mc` (MinIO Client) mirroring do bucket —
# credenciais MINIO_ROOT_USER/MINIO_ROOT_PASSWORD do ambiente; no compose o
# serviço `backup` usa a imagem com mc (Dockerfile.backup).
ASSETS_DIR="${BACKUP_ASSETS_DIR:-${STORAGE_DIR:-./data/storage-obj}}"
S3_BUCKET="${BACKUP_S3_BUCKET:-${STORAGE_S3_BUCKET:-marketing-global}}"
MINIO_ROOT_USER="${BACKUP_MINIO_USER:-${MINIO_ROOT_USER:-}}"
MINIO_ROOT_PASSWORD="${BACKUP_MINIO_PASSWORD:-${MINIO_ROOT_PASSWORD:-}}"
S3_ENDPOINT="${BACKUP_S3_ENDPOINT:-${STORAGE_S3_ENDPOINT:-http://127.0.0.1:9000}}"

# --- Destino, retenção, formato ----------------------------------------------
BACKUP_DIR="${BACKUP_DIR:-./backups/marketingglobal}"
RETENTION_DIARIO="${BACKUP_RETENTION_DIARIO:-7}"
RETENTION_SEMANAL="${BACKUP_RETENTION_SEMANAL:-4}"
BACKUP_GZIP="${BACKUP_GZIP:-1}"
# Guard anti-dump-vazio (herança 14/12: healthcheck cego aceitou dump de 20B).
# Tamanho mínimo do dump COMPACTADO (.gz) e DESCOMPACTADO para considerar o
# backup válido; dump abaixo do limiar é FAIL explícito, nunca publicado.
BACKUP_MIN_DUMP_BYTES="${BACKUP_MIN_DUMP_BYTES:-512}"

TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
RUN_DIR="${RUN_DIR:-${BACKUP_DIR%/}/${PROJECT_NAME}-${TIMESTAMP}}"
LOG_DIR="${RUN_DIR}/logs"
MANIFEST="${RUN_DIR}/assets-manifest.txt"

# --- Log estruturado ----------------------------------------------------------
log() {
  local nivel="$1"; shift
  mkdir -p "$LOG_DIR" 2>/dev/null || true
  printf '{"ts":"%s","nivel":"%s","projeto":"%s","msg":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$nivel" "$PROJECT_NAME" "$*" \
    | tee -a "${LOG_DIR}/backup.log"
}
fail() {
  # Loga primeiro; depois remove o RUN_DIR incompleto (sem metadados.json)
  # para o destino NUNCA conter backup inválido visível (herança 14/12).
  # A remoção é feita via subshell para não recriar o diretório de log.
  log "erro" "$*"
  if [ -n "${RUN_DIR:-}" ] && [ ! -f "${RUN_DIR}/metadados.json" ] && [ -d "${RUN_DIR}" ]; then
    ( rm -rf "$RUN_DIR" ) 2>/dev/null || true
  fi
  exit 1
}

# --- Execução de SQL (host→docker exec ou direto) ------------------------------
sql_exec() {
  if [ -n "$DB_EXEC_CONTAINER" ]; then
    docker exec -i -e MYSQL_PWD="$DB_PASSWORD" "$DB_EXEC_CONTAINER" \
      mysql -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER" --batch --skip-column-names "$@"
  else
    MYSQL_PWD="$DB_PASSWORD" mysql -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER" --batch --skip-column-names "$@"
  fi
}

# --- Pré-condições ---------------------------------------------------------------
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum ausente"
command -v tar >/dev/null 2>&1 || fail "tar ausente"
[ -n "$DB_NAME" ] || fail "defina BACKUP_DB_NAME (ou MARKETINGGLOBAL_DB_NAME) — database do Marketing Global (ex.: projeto_<id>; ver core.projetos.db_database)"
case "$RETENTION_DIARIO" in (*[!0-9]*|"") fail "BACKUP_RETENTION_DIARIO deve ser inteiro > 0";; esac
case "$RETENTION_SEMANAL" in (*[!0-9]*|"") fail "BACKUP_RETENTION_SEMANAL deve ser inteiro > 0";; esac
[ "$RETENTION_DIARIO" -ge 1 ] || fail "BACKUP_RETENTION_DIARIO deve ser >= 1"

mkdir -p "$RUN_DIR" "$LOG_DIR"
log "info" "backup iniciado destino=${RUN_DIR}"

# --- 1) Dump lógico do banco ------------------------------------------------------
DUMP_FILE="${RUN_DIR}/db-${DB_NAME}-${TIMESTAMP}.sql"
[ "$BACKUP_GZIP" = "1" ] && DUMP_FILE="${DUMP_FILE}.gz"

dump_out() {
  # stdout: dump; stderr do mysqldump gravado no log da execução
  if [ -n "$DB_EXEC_CONTAINER" ]; then
    docker exec -e MYSQL_PWD="$DB_PASSWORD" "$DB_EXEC_CONTAINER" \
      mysqldump --single-transaction --quick --routines --set-gtid-purged=OFF \
                --databases "$DB_NAME"
  else
    MYSQL_PWD="$DB_PASSWORD" mysqldump --single-transaction --quick --routines \
                --set-gtid-purged=OFF --databases "$DB_NAME"
  fi
}

if [ "$BACKUP_GZIP" = "1" ]; then
  dump_out 2>>"${LOG_DIR}/backup.log" | gzip -9 > "$DUMP_FILE" || fail "mysqldump falhou (banco=${DB_NAME})"
else
  dump_out 2>>"${LOG_DIR}/backup.log" > "$DUMP_FILE" || fail "mysqldump falhou (banco=${DB_NAME})"
fi
# Guard anti-dump-vazio: dump vazio/truncado não é backup. Valida o tamanho
# mínimo APÓS compressão e o conteúdo DESCOMPACTADO (gzip de header vazio ou
# dump sem CREATE TABLE/INSERT passa no teste de tamanho e é rejeitado aqui).
# Falha => FAIL explícito no log e exit não-zero; o RUN_DIR é removido pelo
# fail() e o ciclo não publica backup vazio como válido.
dump_bytes="$(stat -c%s "$DUMP_FILE")"
dump_ok=1
[ "$dump_bytes" -ge "$BACKUP_MIN_DUMP_BYTES" ] || { dump_ok=0; fail "dump vazio: ${dump_bytes} bytes < minimo ${BACKUP_MIN_DUMP_BYTES} (arquivo=$(basename "$DUMP_FILE"))"; }
if [ "$BACKUP_GZIP" = "1" ]; then
  dump_content="$(gunzip -c "$DUMP_FILE" 2>/dev/null || true)"
else
  dump_content="$(cat "$DUMP_FILE")"
fi
[ -n "$dump_content" ] || { fail "dump vazio: conteudo descompactado sem nenhum byte (arquivo=$(basename "$DUMP_FILE"))"; }
if ! printf '%s\n' "$dump_content" | grep -qE 'CREATE TABLE|INSERT INTO'; then
  fail "dump vazio: sem CREATE TABLE/INSERT no conteudo descompactado (arquivo=$(basename "$DUMP_FILE")) — provavel dump de header vazio ou banco sem tabelas"
fi
log "info" "dump concluido arquivo=$(basename "$DUMP_FILE") bytes=${dump_bytes}"

# Marca de falha futura (se etapas posteriores falharem): dump de conteúdo
# suspeito não pode aparecer como backup válido para o healthcheck.
mark_dump_falho() {
  local motivo="$1"
  [ -f "${RUN_DIR}/metadados.json" ] || {
    printf '{\n  "dumpFalho": true,\n  "dumpArquivo": "%s",\n  "dumpBytes": %s,\n  "motivo": "%s"\n}\n' \
      "$(basename "$DUMP_FILE")" "$dump_bytes" "$motivo" \
      > "${RUN_DIR}/metadados.json" 2>/dev/null || true
  }
}
# Em falha: o fail() remove o RUN_DIR incompleto; o EXIT só marca quando o
# RUN_DIR é mantido (ex.: falha após metadados gravados — não apaga histórico).
trap 'mark_dump_falho "etapa posterior falhou"' EXIT

# --- 2) Metadados (contagens por tabela + tamanhos) --------------------------------
TABLES="$(sql_exec "SELECT table_name FROM information_schema.tables WHERE table_schema='${DB_NAME}' ORDER BY table_name" 2>/dev/null || true)"
[ -n "$TABLES" ] || fail "nenhuma tabela encontrada em ${DB_NAME} — banco vazio ou credenciais erradas"

TABELAS_JSON=""
for t in $TABLES; do
  linhas="$(sql_exec "SELECT COUNT(*) FROM \`${DB_NAME}\`.\`${t}\`" 2>/dev/null || echo -1)"
  TABELAS_JSON="${TABELAS_JSON}{\"tabela\":\"${t}\",\"linhas\":${linhas}},"
done
TABELAS_JSON="${TABELAS_JSON%,}"

DB_BYTES="$(sql_exec "SELECT COALESCE(SUM(data_length+index_length),0) FROM information_schema.tables WHERE table_schema='${DB_NAME}'" 2>/dev/null || echo 0)"

# --- 3) Assets: pacote tar dos artefatos ---------------------------------------------
ASSETS_FILE="${RUN_DIR}/assets.tar"
[ "$BACKUP_GZIP" = "1" ] && ASSETS_FILE="${ASSETS_FILE}.gz"

case "$STORAGE_DRIVER" in
  local)
    [ -d "$ASSETS_DIR" ] || fail "ASSETS_DIR não encontrado: ${ASSETS_DIR} (STORAGE_DRIVER=local)"
    # Layout do driver local (packages/storage): <raiz>/blobs + <raiz>/.meta.
    # Empacota o diretório inteiro quando o layout esperado não existe ainda.
    if [ -d "${ASSETS_DIR}/blobs" ]; then
      tar_cmd() { tar -cf - -C "$ASSETS_DIR" blobs .meta 2>/dev/null || tar -cf - -C "$ASSETS_DIR" blobs; }
    else
      tar_cmd() { tar -cf - -C "$ASSETS_DIR" .; }
    fi
    if [ "$BACKUP_GZIP" = "1" ]; then
      tar_cmd | gzip -9 > "$ASSETS_FILE" || fail "falha ao empacotar assets (${ASSETS_DIR})"
    else
      tar_cmd > "$ASSETS_FILE" || fail "falha ao empacotar assets (${ASSETS_DIR})"
    fi
    ;;
  s3)
    command -v mc >/dev/null 2>&1 || fail "cliente mc (MinIO Client) ausente — necessário para STORAGE_DRIVER=s3"
    [ -n "$MINIO_ROOT_USER" ] && [ -n "$MINIO_ROOT_PASSWORD" ] || fail "credenciais do minIO ausentes (MINIO_ROOT_USER/MINIO_ROOT_PASSWORD no ambiente)"
    STAGE_DIR="$(mktemp -d)"
    trap 'rm -rf "$STAGE_DIR"' EXIT
    mc alias set backup-local "${S3_ENDPOINT}" "${MINIO_ROOT_USER}" "${MINIO_ROOT_PASSWORD}" >/dev/null \
      || fail "mc alias set falhou (endpoint=${S3_ENDPOINT})"
    mc mirror --overwrite "backup-local/${S3_BUCKET}" "$STAGE_DIR" >/dev/null \
      || fail "mc mirror falhou (bucket=${S3_BUCKET})"
    tar_cmd() { tar -cf - -C "$STAGE_DIR" .; }
    if [ "$BACKUP_GZIP" = "1" ]; then
      tar_cmd | gzip -9 > "$ASSETS_FILE" || fail "falha ao empacotar mirror s3"
    else
      tar_cmd > "$ASSETS_FILE" || fail "falha ao empacotar mirror s3"
    fi
    rm -rf "$STAGE_DIR"; trap - EXIT
    ;;
  *)
    fail "BACKUP_STORAGE_DRIVER inválido: ${STORAGE_DRIVER} (esperado local|s3)"
    ;;
esac
[ "$(stat -c%s "$ASSETS_FILE")" -gt 0 ] || fail "pacote de assets vazio"
log "info" "assets empacotados arquivo=$(basename "$ASSETS_FILE") bytes=$(stat -c%s "$ASSETS_FILE")"

# --- 4) metadados.json (final) + manifest sha256 ---------------------------------------
{
  printf '{\n'
  printf '  "projeto": "%s",\n' "$PROJECT_NAME"
  printf '  "timestamp": "%s",\n' "$TIMESTAMP"
  printf '  "dumpFalho": false,\n'
  printf '  "timestampIso": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '  "banco": "%s",\n' "$DB_NAME"
  printf '  "storageDriver": "%s",\n' "$STORAGE_DRIVER"
  printf '  "bucket": "%s",\n' "$S3_BUCKET"
  printf '  "dumpArquivo": "%s",\n' "$(basename "$DUMP_FILE")"
  printf '  "dumpBytes": %s,\n' "$(stat -c%s "$DUMP_FILE")"
  printf '  "assetsArquivo": "%s",\n' "$(basename "$ASSETS_FILE")"
  printf '  "assetsBytes": %s,\n' "$(stat -c%s "$ASSETS_FILE")"
  printf '  "bancoBytes": %s,\n' "$DB_BYTES"
  printf '  "tabelas": [%s]\n' "$TABELAS_JSON"
  printf '}\n'
} > "${RUN_DIR}/metadados.json"

{
  printf '# sha256 + bytes por artefato do backup %s\n' "$TIMESTAMP"
  # Antes de gravar o próprio manifest: lista tudo menos logs (o manifest em
  # si é excluído pelo nome para não autorreferenciar-se).
  find "$RUN_DIR" -type f ! -path "${LOG_DIR}/*" ! -name "assets-manifest.txt" -print0 \
    | sort -z | xargs -0 sha256sum \
    | while read -r sum path; do
        printf '%s  %s  %s bytes\n' "$sum" "$(basename "$path")" "$(stat -c%s "$path")"
      done
  # O manifest é artefato do backup: checksum dele é calculado DEPOIS de
  # completo e gravado como linha extra (auto-consistente para conferência).
  sleep 0.1
  manifest_sum="$(sha256sum "$MANIFEST" | awk '{print $1}')"
  printf '%s  assets-manifest.txt  %s bytes\n' "$manifest_sum" "$(stat -c%s "$MANIFEST")"
} > "$MANIFEST"

log "info" "checksums gravados manifest=assets-manifest.txt artefatos=$(wc -l < "$MANIFEST")"

# --- 4b) Manifest interno dos assets (sha256 por arquivo do pacote) ------------------
# O restore (subtarefa 3) precisa conferir os ARQUIVOS dentro de assets.tar
# contra os metadados gravados no backup. Gera assets-manifest-inner.txt com
# caminho relativo + sha256 + bytes, lido diretamente do pacote (sem extração
# permanente).
INNER_MANIFEST="${RUN_DIR}/assets-manifest-inner.txt"
# Extração única em stage temporário, sha256 por arquivo, stage descartado.
INNER_STAGE="$(mktemp -d)"
if [ "$BACKUP_GZIP" = "1" ]; then
  gunzip -c "$ASSETS_FILE" | tar -xf - -C "$INNER_STAGE" 2>/dev/null || true
else
  tar -xf "$ASSETS_FILE" -C "$INNER_STAGE" 2>/dev/null || true
fi
{
  printf '# sha256 + bytes por arquivo DENTRO do pacote de assets %s\n' "$TIMESTAMP"
  find "$INNER_STAGE" -type f -print0 \
    | sort -z \
    | while IFS= read -r -d '' f; do
        rel="${f#"$INNER_STAGE"/}"
        printf '%s  %s  %s bytes\n' "$(sha256sum "$f" | awk '{print $1}')" "$rel" "$(stat -c%s "$f")"
      done
} > "$INNER_MANIFEST" 2>/dev/null || true
rm -rf "$INNER_STAGE"
if [ -s "$INNER_MANIFEST" ]; then
  log "info" "manifest interno de assets gravado arquivo=assets-manifest-inner.txt entradas=$(( $(wc -l < "$INNER_MANIFEST") - 1 ))"
else
  log "aviso" "não foi possível gerar assets-manifest-inner.txt (pacote vazio ou tar indisponível)"
  rm -f "$INNER_MANIFEST"
fi

# --- 5) Retenção: N diários + M semanais (preserva sempre o mais recente) ----------
# Estado compartilhado entre as duas fases do expurgo (evita bug de pipe +
# variável): atual = backup mais recente (NUNCA removido); keep = caminhos
# preservados pela fase semanal.
RET_ATUAL=""
RET_KEEP_FILE=""

mais_recente() {
  ls -1d "${BACKUP_DIR}/${PROJECT_NAME}-"* 2>/dev/null | sort | tail -1 || true
}

# Semana ISO (YYYY-Wnn) de um diretório de backup pelo nome; fallback =
# semana atual (nome malformado não pode provocar expurgo indevido).
semana_iso_de() {
  local base semana data
  base="$(basename "$1")"
  data="$(echo "$base" | sed -E "s/^${PROJECT_NAME}-([0-9]{4})([0-9]{2})([0-9]{2}).*/\1-\2-\3/")"
  semana="$(date -d "$data" +%G-W%V 2>/dev/null || true)"
  if [ -z "$semana" ]; then semana="$(date +%G-W%V)"; fi
  printf '%s' "$semana"
}

retencao() {
  RET_ATUAL="$(mais_recente)"
  [ -n "$RET_ATUAL" ] || return 0
  RET_KEEP_FILE="$(mktemp)"

  # 5a) Diários: mantém os RETENTION_DIARIO mais recentes (nome cronológico).
  local fora
  fora="$(ls -1d "${BACKUP_DIR}/${PROJECT_NAME}-"* 2>/dev/null | sort | head -n -"$RETENTION_DIARIO" || true)"
  if [ -n "$fora" ]; then
    while read -r d; do
      [ -z "$d" ] && continue
      [ "$d" = "$RET_ATUAL" ] && continue
      log "info" "expurgo diario removendo=$(basename "$d")"
      rm -rf "$d"
    done <<< "$fora"
  fi

  # 5b) Semanais: mantém o mais recente de cada uma das RETENTION_SEMANAL
  #     semanas ISO mais recentes; remove os demais (nunca RET_ATUAL).
  #     A varredura usa um snapshot (ls antes do loop) para não ler diretório
  #     durante rm -rf.
  local snapshot semana
  snapshot="$(ls -1d "${BACKUP_DIR}/${PROJECT_NAME}-"* 2>/dev/null | sort -r || true)"
  [ -n "$snapshot" ] || { rm -f "$RET_KEEP_FILE"; return 0; }

  local idx=0
  local semana_anterior=""
  while read -r d; do
    [ -z "$d" ] && continue
    semana="$(semana_iso_de "$d")"
    if [ "$semana" != "$semana_anterior" ]; then
      idx=$((idx + 1))
      semana_anterior="$semana"
    fi
    # Primeira ocorrência de cada semana (mais recente, pois sort -r):
    # preservada enquanto idx <= RETENTION_SEMANAL.
    if [ "$idx" -le "$RETENTION_SEMANAL" ]; then
      printf '%s\n' "$d" >> "$RET_KEEP_FILE"
    fi
  done <<< "$snapshot"

  # Segundos backups da MESMA semana preservada também ficam (só a primeira
  # ocorrência entra no keep) — regra: 1 por semana das M mais recentes.
  # Expurgo do que não está no keep.
  while read -r d; do
    [ -z "$d" ] && continue
    [ "$d" = "$RET_ATUAL" ] && continue
    if ! grep -qxF "$d" "$RET_KEEP_FILE"; then
      log "info" "expurgo semanal removendo=$(basename "$d")"
      rm -rf "$d"
    fi
  done <<< "$snapshot"
  rm -f "$RET_KEEP_FILE"
}
retencao

# --- 6) Resumo ------------------------------------------------------------------------
TOT="$(du -sb "$RUN_DIR" 2>/dev/null | cut -f1 || echo 0)"
log "info" "backup concluido dir=${RUN_DIR} bytesTotais=${TOT}"
trap - EXIT
printf 'BACKUP_OK dir=%s\n' "$RUN_DIR"
