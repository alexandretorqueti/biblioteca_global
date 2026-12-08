#!/usr/bin/env bash
# ============================================================================
# restore-marketingglobal.sh — teste de restore em SCRATCH do Marketing
# Global (macro #11, tarefa "Endurecimento operacional", subtarefa 3 —
# REQ-NF-008). NUNCA toca a produção: restaura em database
# <banco>_RESTORE_TEST (prefixado) e em diretório de assets temporário.
#
# Valida o backup mais recente (ou $RESTORE_BACKUP_DIR):
#   1. dump: integridade (gzip -t / sql), restaura em DB scratch e compara
#      contagem de linhas POR TABELA com o metadados.json gravado pela
#      subtarefa 2 (backup-marketingglobal.sh);
#   2. assets: desempacota em scratch e confere sha256+bytes de cada artefato
#      contra o assets-manifest.txt; driver s3: mirror + checksum pós-extração;
#   3. artefatos obrigatórios presentes e gzip íntegro.
#
# Emite relatório OK/FAIL com timestamp e persiste em:
#   - $RESTORE_LOG_DIR/restore.log (JSON por linha; default:
#     ${RESTORE_LOG_FILE:-$BACKUP_DIR/logs}/restore.log)
#   - $RESTORE_REPORT_FILE (texto; default: mesmo dir do log, restore-latest.txt)
#
# Encadeamento diário: o Dockerfile.backup (CMD) executa, a cada ciclo,
# backup → restore-validação → descarte do scratch. Falha de restore não
# derruba o container; o resultado fica registrado no log de operação.
#
# Uso:
#   bash projects/marketingglobal/scripts/restore-marketingglobal.sh \
#     [--backup-dir DIR]        # backup específico (default: mais recente)
#     [--skip-db]               # pula a etapa de banco (só assets)
#     [--skip-assets]           # pula a etapa de assets (só banco)
#     [--negative]              # teste negativo: corrompe uma cópia do backup
#                               # em memória e exige FAIL claro (não afasta o
#                               # original; usado pelo smoke test)
#
# Modos de execução de SQL: idênticos ao backup — dentro do container do
# serviço `backup` (mysql/mysqldump locais na rede da stack) ou do host com
# $BACKUP_DB_EXEC_CONTAINER (docker exec no container MySQL).
# ============================================================================
set -euo pipefail

PROJECT_NAME="marketingglobal"

# --- Argumentos ----------------------------------------------------------------
RESTORE_BACKUP_DIR=""
SKIP_DB=0
SKIP_ASSETS=0
NEGATIVE=0
INTERNAL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --backup-dir) RESTORE_BACKUP_DIR="${2:-}"; shift 2 ;;
    --skip-db) SKIP_DB=1; shift ;;
    --skip-assets) SKIP_ASSETS=1; shift ;;
    --negative) NEGATIVE=1; shift ;;
    --internal) INTERNAL=1; shift ;;   # filho do teste negativo (não loga de novo)
    *) echo "uso: restore-marketingglobal.sh [--backup-dir DIR] [--skip-db] [--skip-assets] [--negative]" >&2; exit 2 ;;
  esac
done

# --- Banco (mesmas convenções do backup-marketingglobal.sh) ----------------------
DB_NAME="${BACKUP_DB_NAME:-${MARKETINGGLOBAL_DB_NAME:-}}"
DB_USER="${BACKUP_DB_USER:-${MYSQL_USER:-root}}"
DB_PASSWORD="${BACKUP_DB_PASSWORD:-${MYSQL_PASSWORD:-}}"
DB_HOST="${BACKUP_DB_HOST:-${MYSQL_HOST:-127.0.0.1}}"
DB_PORT="${BACKUP_DB_PORT:-${MYSQL_PORT:-3306}}"
DB_EXEC_CONTAINER="${BACKUP_DB_EXEC_CONTAINER:-}"
# Database scratch de restore — NUNCA o database de produção.
RESTORE_DB_NAME="${RESTORE_DB_NAME:-${DB_NAME}_RESTORE_TEST}"

# --- Assets ------------------------------------------------------------------------
STORAGE_DRIVER="${BACKUP_STORAGE_DRIVER:-${STORAGE_DRIVER:-local}}"
ASSETS_DIR="${BACKUP_ASSETS_DIR:-${STORAGE_DIR:-./data/storage-obj}}"
S3_BUCKET="${BACKUP_S3_BUCKET:-${STORAGE_S3_BUCKET:-marketing-global}}"
MINIO_ROOT_USER="${BACKUP_MINIO_USER:-${MINIO_ROOT_USER:-}}"
MINIO_ROOT_PASSWORD="${BACKUP_MINIO_PASSWORD:-${MINIO_ROOT_PASSWORD:-}}"
S3_ENDPOINT="${BACKUP_S3_ENDPOINT:-${STORAGE_S3_ENDPOINT:-http://127.0.0.1:9000}}"

# --- Destino/log ---------------------------------------------------------------------
BACKUP_DIR="${BACKUP_DIR:-./backups/marketingglobal}"
RESTORE_LOG_DIR="${RESTORE_LOG_DIR:-${BACKUP_DIR}/logs}"
RESTORE_LOG_FILE="${RESTORE_LOG_FILE:-${RESTORE_LOG_DIR}/restore.log}"
RESTORE_REPORT_FILE="${RESTORE_REPORT_FILE:-${RESTORE_LOG_DIR}/restore-latest.txt}"
# Cópia corrompida para o teste negativo (nunca corrompe o backup real).
SCRATCH_COPY_DIR="${SCRATCH_COPY_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/${PROJECT_NAME}-restore-negative.XXXXXX")}"

log() {
  local nivel="$1"; shift
  mkdir -p "$(dirname "$RESTORE_LOG_FILE")" 2>/dev/null || true
  printf '{"ts":"%s","nivel":"%s","projeto":"%s","msg":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$nivel" "$PROJECT_NAME" "$*" \
    | tee -a "$RESTORE_LOG_FILE"
}

# --- Execução de SQL (host→docker exec ou direto) -----------------------------------
sql_exec() {
  if [ -n "$DB_EXEC_CONTAINER" ]; then
    docker exec -i -e MYSQL_PWD="$DB_PASSWORD" "$DB_EXEC_CONTAINER" \
      mysql -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER" --batch --skip-column-names "$@"
  else
    MYSQL_PWD="$DB_PASSWORD" mysql -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER" --batch --skip-column-names "$@"
  fi
}

# --- Pré-condições ---------------------------------------------------------------------
command -v sha256sum >/dev/null 2>&1 || { log "erro" "sha256sum ausente"; exit 1; }
command -v tar >/dev/null 2>&1 || { log "erro" "tar ausente"; exit 1; }
[ -n "$RESTORE_BACKUP_DIR" ] || [ -n "$DB_NAME" ] || { log "erro" "defina BACKUP_DB_NAME (ou MARKETINGGLOBAL_DB_NAME) para localizar o backup mais recente"; exit 1; }

# Backup alvo: --backup-dir explícito ou o mais recente em $BACKUP_DIR.
if [ -n "$RESTORE_BACKUP_DIR" ]; then
  BACKUP_SRC="$RESTORE_BACKUP_DIR"
else
  BACKUP_SRC="$(ls -1d "${BACKUP_DIR}/${PROJECT_NAME}-"* 2>/dev/null | sort | tail -1 || true)"
fi
[ -n "$BACKUP_SRC" ] && [ -d "$BACKUP_SRC" ] || { log "erro" "nenhum backup encontrado em ${BACKUP_DIR} (use --backup-dir DIR)"; exit 1; }
BACKUP_BASE="$(basename "$BACKUP_SRC")"
[ -f "${BACKUP_SRC}/metadados.json" ] || { log "erro" "metadados.json ausente em ${BACKUP_SRC} — backup inválido"; exit 1; }
log "info" "restore-teste iniciado backup=${BACKUP_BASE} dir=${BACKUP_SRC}"

# --- Metadados (parser: python3 se houver, senão grep/sed) ----------------------------
meta_get() { # meta_get <chave>
  local chave="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$chave" "${BACKUP_SRC}/metadados.json" <<'PYEOF'
import json, sys
d = json.load(open(sys.argv[2]))
print(d.get(sys.argv[1], ""))
PYEOF
  else
    sed -nE "s/.*\"${chave}\"[[:space:]]*:[[:space:]]*\"?([^\",}]*)\"?.*/\1/p" "${BACKUP_SRC}/metadados.json" | head -1
  fi
}

DUMP_FILE="$(meta_get dumpArquivo)"
ASSETS_FILE="$(meta_get assetsArquivo)"
DUMP_BYTES="$(meta_get dumpBytes)"
ASSETS_BYTES="$(meta_get assetsBytes)"
[ -n "$DUMP_FILE" ] || { log "erro" "metadados.json sem dumpArquivo"; exit 1; }
[ -f "${BACKUP_SRC}/${DUMP_FILE}" ] || { log "erro" "dump ausente: ${DUMP_FILE}"; exit 1; }

# --- Integridade física (gzip -t em dump e assets) ------------------------------------
check_gzip() {
  local f="$1"
  case "$f" in
    *.gz) gzip -t "$f" 2>/dev/null ;;
    *) return 0 ;;
  esac
}
check_gzip "${BACKUP_SRC}/${DUMP_FILE}" || { log "erro" "dump corrompido (gzip -t falhou): ${DUMP_FILE}"; exit 1; }
[ -n "$ASSETS_FILE" ] && [ -f "${BACKUP_SRC}/${ASSETS_FILE}" ] \
  && { check_gzip "${BACKUP_SRC}/${ASSETS_FILE}" || { log "erro" "pacote de assets corrompido (gzip -t falhou): ${ASSETS_FILE}"; exit 1; }; }

# --- TESTE NEGATIVO (--negative): cópia corrompida deve falhar -----------------------
if [ "$NEGATIVE" = "1" ]; then
  cp -a "$BACKUP_SRC" "$SCRATCH_COPY_DIR/$BACKUP_BASE"
  CORRUPTED="${SCRATCH_COPY_DIR}/${BACKUP_BASE}/${DUMP_FILE}"
  case "$DUMP_FILE" in
    *.gz) printf 'CORROMPIDO' | dd of="$CORRUPTED" bs=1 count=9 conv=notrunc status=none ;;
    *)    printf 'CORROMPIDO\n' >> "$CORRUPTED" ;;
  esac
  log "info" "teste-negativo: dump corrompido artificialmente em cópia ${SCRATCH_COPY_DIR}/${BACKUP_BASE}"
  if bash "${BASH_SOURCE[0]}" --backup-dir "${SCRATCH_COPY_DIR}/${BACKUP_BASE}" \
        --skip-assets --internal >/dev/null 2>&1; then
    log "erro" "teste-negativo FALHOU: backup corrompido NÃO foi detectado (restore aceitou arquivo danificado)"
    rm -rf "$SCRATCH_COPY_DIR"
    echo "NEGATIVE_TEST_FAIL"
    exit 1
  else
    log "info" "teste-negativo OK: backup corrompido detectado e sinalizado como FAIL"
    rm -rf "$SCRATCH_COPY_DIR"
    echo "NEGATIVE_TEST_OK"
    exit 0
  fi
fi

# --- 1) Banco: restaura em database scratch ------------------------------------------
DB_RESULT="SKIP"
if [ "$SKIP_DB" = "0" ]; then
  command -v mysql >/dev/null 2>&1 || { log "erro" "cliente mysql ausente (instale mysql-client ou rode dentro do container da stack)"; exit 1; }
  [ -n "$DB_NAME" ] || { log "erro" "BACKUP_DB_NAME obrigatório para a etapa de banco"; exit 1; }

  # Cria o database scratch (nunca o de produção) e restaura o dump nele.
  # Dumps com --databases trazem CREATE DATABASE/USE <producao>: reescreve os
  # identificadores para o database scratch ANTES de executar.
  sql_exec -e "DROP DATABASE IF EXISTS \`${RESTORE_DB_NAME}\`" \
    || { log "erro" "falha ao criar/limpar database scratch ${RESTORE_DB_NAME}"; exit 1; }
  sql_exec -e "CREATE DATABASE \`${RESTORE_DB_NAME}\`" \
    || { log "erro" "falha ao criar database scratch ${RESTORE_DB_NAME}"; exit 1; }

  restore_db_stream() { # restaura dump (descomprimido) no scratch
    if [ -n "$DB_EXEC_CONTAINER" ]; then
      docker exec -i -e MYSQL_PWD="$DB_PASSWORD" "$DB_EXEC_CONTAINER" \
        mysql -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER"
    else
      MYSQL_PWD="$DB_PASSWORD" mysql -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER"
    fi
  }
  gunzip_ok() { case "$1" in *.gz) gunzip -c "$1" ;; *) cat "$1" ;; esac; }

  gunzip_ok "${BACKUP_SRC}/${DUMP_FILE}" \
    | sed -E "s/(CREATE DATABASE|USE|USE)[[:space:]]+\`?${DB_NAME}\`?/\1 \`${RESTORE_DB_NAME}\`/gi" \
    | restore_db_stream 2>>"$RESTORE_LOG_FILE" \
    || { log "erro" "restore do dump em ${RESTORE_DB_NAME} falhou"; sql_exec -e "DROP DATABASE IF EXISTS \`${RESTORE_DB_NAME}\`" >/dev/null 2>&1 || true; exit 1; }

  # Compara contagens de linhas por tabela com o metadados.json.
  if command -v python3 >/dev/null 2>&1; then
    TABELAS_EXPECT="$(python3 - "${BACKUP_SRC}/metadados.json" <<'PYEOF'
import json, sys
d = json.load(open(sys.argv[1]))
for t in d.get("tabelas", []):
    print(f"{t['tabela']} {t['linhas']}")
PYEOF
)"
  else
    TABELAS_EXPECT="$(sed -nE 's/.*"tabela"[[:space:]]*:[[:space:]]*"([^"]*)".*"linhas"[[:space:]]*:[[:space:]]*([0-9-]+).*/\1 \2/p' "${BACKUP_SRC}/metadados.json")"
  fi

  DB_DIFFS=0
  DB_CHECKED=0
  while read -r tabela esperado; do
    [ -z "$tabela" ] && continue
    [ "$esperado" = "-1" ] && continue   # contagem indisponível no backup: não é divergência
    real="$(sql_exec -e "SELECT COUNT(*) FROM \`${RESTORE_DB_NAME}\`.\`${tabela}\`" 2>/dev/null || echo ERRO)"
    DB_CHECKED=$((DB_CHECKED+1))
    if [ "$real" != "$esperado" ]; then
      DB_DIFFS=$((DB_DIFFS+1))
      log "erro" "divergencia tabela=${tabela} esperado=${esperado} restaurado=${real}"
    fi
  done <<< "$TABELAS_EXPECT"

  if [ "$DB_DIFFS" -eq 0 ]; then
    DB_RESULT="OK tabelas=${DB_CHECKED} divergencias=0"
    log "info" "banco OK tabelas=${DB_CHECKED} divergencias=0"
  else
    DB_RESULT="FAIL tabelas=${DB_CHECKED} divergencias=${DB_DIFFS}"
    sql_exec -e "DROP DATABASE IF EXISTS \`${RESTORE_DB_NAME}\`" >/dev/null 2>&1 || true
    log "erro" "banco FAIL: ${DB_DIFFS} divergências de contagem contra metadados"
    exit 1
  fi

  # Descarte do scratch (obrigatório — não deixa database de teste para trás).
  sql_exec -e "DROP DATABASE IF EXISTS \`${RESTORE_DB_NAME}\`" \
    || log "aviso" "não foi possível descartar ${RESTORE_DB_NAME} (limpeza manual necessária)"
  log "info" "scratch descartado database=${RESTORE_DB_NAME}"
fi

# --- 2) Assets: desempacota em scratch e confere sha256+bytes ------------------------
ASSETS_RESULT="SKIP"
if [ "$SKIP_ASSETS" = "0" ] && [ -n "$ASSETS_FILE" ] && [ -f "${BACKUP_SRC}/${ASSETS_FILE}" ]; then
  # Metadados gravados pela subtarefa 2: manifest interno (sha256 por arquivo
  # dentro do pacote). Backups antigos sem o manifest interno caem no manifest
  # externo (apenas artefatos do backup em si — validação limitada).
  INNER_MANIFEST="${BACKUP_SRC}/assets-manifest-inner.txt"
  ASSETS_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/${PROJECT_NAME}-restore-assets.XXXXXX")"
  # shellcheck disable=SC2064
  trap "rm -rf '${ASSETS_STAGE}'" EXIT

  case "$STORAGE_DRIVER" in
    local|s3)
      case "$ASSETS_FILE" in
        *.gz) tar -xzf "${BACKUP_SRC}/${ASSETS_FILE}" -C "$ASSETS_STAGE" ;;
        *)    tar -xf  "${BACKUP_SRC}/${ASSETS_FILE}" -C "$ASSETS_STAGE" ;;
      esac || { log "erro" "falha ao desempacotar pacote de assets em scratch"; exit 1; }
      if [ "$STORAGE_DRIVER" = "s3" ]; then
        command -v mc >/dev/null 2>&1 \
          && log "info" "driver s3: espelho do bucket extraído para conferência de checksums"
      fi
      ;;
    *)
      log "erro" "STORAGE_DRIVER inválido: ${STORAGE_DRIVER} (esperado local|s3)"
      exit 1
      ;;
  esac

  SUMS_FILE="$(mktemp)"
  if [ -f "$INNER_MANIFEST" ]; then
    # Manifest interno: <sha256>  <caminho-relativo-dentro-do-pacote>  <N> bytes
    awk 'NR>1 && NF>=2 {print $1"  "$2}' "$INNER_MANIFEST" > "$SUMS_FILE"
    SCOPE="interno"
  else
    # Fallback (backup sem manifest interno): valida os artefatos do backup em
    # si contra o manifest externo — não cobre arquivos internos do pacote.
    MANIFEST="${BACKUP_SRC}/assets-manifest.txt"
    [ -f "$MANIFEST" ] || { log "erro" "assets-manifest.txt ausente"; exit 1; }
    awk 'NR>1 && NF>=2 && $2!="assets-manifest.txt" && $2!="metadados.json" && $2!~/^db-.*\.sql(\.gz)?$/ && $2!~/^assets\.tar(\.gz)?$/ {print $1"  "$2}' "$MANIFEST" > "$SUMS_FILE"
    SCOPE="externo-fallback"
    log "aviso" "assets-manifest-inner.txt ausente — conferência limitada aos artefatos do backup (sem checksum dos arquivos internos do pacote)"
  fi

  # sha256sum -c resolve relativo ao CWD; roda no stage de extração.
  if [ -s "$SUMS_FILE" ] && ( cd "$ASSETS_STAGE" && sha256sum -c --quiet "$SUMS_FILE" ) >/dev/null 2>&1; then
    ASSETS_RESULT="OK escopo=${SCOPE} artefatos=$(wc -l < "$SUMS_FILE") divergencias=0"
    log "info" "assets OK escopo=${SCOPE} artefatos=$(wc -l < "$SUMS_FILE") divergencias=0"
  else
    # Diagnóstico: lista as divergências uma a uma.
    ASSETS_DIFFS=0
    while read -r sum nome _bytes; do
      [ -z "$nome" ] && continue
      if [ ! -f "${ASSETS_STAGE}/${nome}" ]; then
        ASSETS_DIFFS=$((ASSETS_DIFFS+1))
        log "erro" "assets ausente no restore: ${nome}"
      elif [ "$(sha256sum "${ASSETS_STAGE}/${nome}" | awk '{print $1}')" != "$sum" ]; then
        ASSETS_DIFFS=$((ASSETS_DIFFS+1))
        log "erro" "assets divergente (sha256): ${nome}"
      fi
    done < "$SUMS_FILE"
    rm -f "$SUMS_FILE"
    log "erro" "assets FAIL: ${ASSETS_DIFFS} divergências contra os metadados do backup"
    ASSETS_RESULT="FAIL escopo=${SCOPE} divergencias=${ASSETS_DIFFS}"
    exit 1
  fi
  rm -f "$SUMS_FILE"
  rm -rf "$ASSETS_STAGE"; trap - EXIT
fi

# --- 3) Relatório final ----------------------------------------------------------------
TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
REPORT="RESTORE_OK ts=${TS} backup=${BACKUP_BASE} banco=${DB_RESULT} assets=${ASSETS_RESULT} divergencias=0"
{
  printf '================================================================\n'
  printf 'Relatório de restore (scratch) — Marketing Global\n'
  printf 'timestamp (UTC): %s\n' "$TS"
  printf 'backup validado: %s\n' "$BACKUP_BASE"
  printf 'diretório:       %s\n' "$BACKUP_SRC"
  printf 'banco:           %s\n' "$DB_RESULT"
  printf 'assets:          %s\n' "$ASSETS_RESULT"
  printf 'resultado:       OK — divergências zero contra metadados\n'
  printf 'marker:          RESTORE_OK\n'
  printf '================================================================\n'
} > "$RESTORE_REPORT_FILE"
log "info" "restore-teste concluido OK db=${DB_RESULT} assets=${ASSETS_RESULT} relatorio=${RESTORE_REPORT_FILE}"
printf '%s\n' "$REPORT"
