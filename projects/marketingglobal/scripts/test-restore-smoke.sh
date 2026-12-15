#!/usr/bin/env bash
# ============================================================================
# Teste de fumaça do restore-marketingglobal.sh (macro #11, subtarefa 3).
# Sem MySQL real: shims de mysql/mysqldump (mesmo padrão do
# test-backup-smoke.sh) + storage local fake.
#
# Valida:
#   1. backup → restore OK: contagens conferem com metadados.json, assets
#      sha256 batem com o manifest, scratch descartado, relatório persistido;
#   2. teste NEGATIVO: dump corrompido artificialmente é detectado e o
#      restore sinaliza FAIL com mensagem clara;
#   3. manifest divergente (sha256 adulterado) também vira FAIL.
#
# Esperado no final: SMOKE_RESTORE_OK
# ============================================================================
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT
SHIM="$WORK/shim"
mkdir -p "$SHIM"

# Contagens "reais" do banco fake — o shim mysql as devolve tanto no dump
# quanto no COUNT do restore (restauração fiel => divergência zero).
TABELAS="campanhas briefs pecas jobs assets publicacoes"
LINHAS=3

# --- fake mysql: metadados (information_schema/COUNT) + DDL/DML de restore -----
cat > "$SHIM/mysql" <<'EOF'
#!/usr/bin/env bash
sql=""
for a in "$@"; do case "$a" in --*) ;; *) sql="$sql $a";; esac; done
# DDL/DML executado no restore: aceita silenciosamente (grava em log interno)
case "$sql" in
  *"DROP DATABASE"*|*"CREATE DATABASE"*) exit 0 ;;
esac
# Restore em scratch: stream de DDL/DML via stdin (mysql real lê tudo) —
# consome por completo para não provocar SIGPIPE no sed do pipeline.
if [ "$#" -eq 6 ]; then
  cat >/dev/null 2>&1 || true
  exit 0
fi
if echo "$sql" | grep -q "information_schema.tables"; then
  if echo "$sql" | grep -q "SUM(data_length"; then echo 12345; else
    printf 'campanhas\nbriefs\npecas\njobs\nassets\npublicacoes\n'
  fi
elif echo "$sql" | grep -q "COUNT"; then
  echo 3
fi
exit 0
EOF

# --- fake mysqldump: dump SQL mínimo plausível --------------------------------
cat > "$SHIM/mysqldump" <<'EOF'
#!/usr/bin/env bash
{
  echo "-- MySQL dump fake (teste de fumaça do restore)"
  echo "CREATE TABLE campanhas (id INT);"
  for i in $(seq 1 100); do echo "INSERT INTO campanhas VALUES ($i, 'campanha de teste número $i com texto maior para dump plausível $RANDOM$RANDOM');"; done
  echo "-- fim"
}
exit 0
EOF
chmod +x "$SHIM/mysql" "$SHIM/mysqldump"

BACKUP_SCRIPT="$HERE/backup-marketingglobal.sh"
RESTORE_SCRIPT="$HERE/restore-marketingglobal.sh"

export PATH="$SHIM:$PATH"
export BACKUP_DB_NAME="projeto_teste"
export BACKUP_DB_PASSWORD="***"
export BACKUP_STORAGE_DRIVER="local"
export BACKUP_ASSETS_DIR="$WORK/storage-obj"
export BACKUP_DIR="$WORK/backups"
export BACKUP_GZIP=1
export RESTORE_LOG_DIR="$WORK/logs-operacao"

# storage local fake: layout blobs/.meta do driver local
mkdir -p "$BACKUP_ASSETS_DIR/blobs/peca/1/rev/1" "$BACKUP_ASSETS_DIR/.meta/peca/1/rev/1"
echo "fake-mp4" > "$BACKUP_ASSETS_DIR/blobs/peca/1/rev/1/final.mp4"
echo '{"contentType":"video/mp4"}' > "$BACKUP_ASSETS_DIR/.meta/peca/1/rev/1/final.mp4.json"

echo "== 1) backup real =="
"$BACKUP_SCRIPT" >/dev/null
RUN1="$(ls -1d "$BACKUP_DIR"/marketingglobal-* | head -1)"
[ -f "$RUN1/metadados.json" ] || { echo "FALHOU: backup sem metadados"; exit 1; }
echo "backup: $(basename "$RUN1")"

echo "== 2) restore em scratch (positivo) =="
"$RESTORE_SCRIPT" --backup-dir "$RUN1"
echo "RESTORE_POSITIVO_OK"

# Relatório persistido com timestamp (restore-latest.txt tem o conteúdo do
# relatório; o marker RESTORE_OK vai no stdout e no log estruturado).
[ -f "$RESTORE_LOG_DIR/restore.log" ] || { echo "FALHOU: restore.log não persistido"; exit 1; }
grep -q '"nivel":"info"' "$RESTORE_LOG_DIR/restore.log" || { echo "FALHOU: log sem entrada info"; exit 1; }
grep -q "restore-teste concluido OK" "$RESTORE_LOG_DIR/restore.log" || { echo "FALHOU: log sem conclusão OK"; exit 1; }
[ -f "$RESTORE_LOG_DIR/restore-latest.txt" ] || { echo "FALHOU: relatório restore-latest.txt ausente"; exit 1; }
grep -q "Relatório de restore" "$RESTORE_LOG_DIR/restore-latest.txt" || { echo "FALHOU: relatório sem título"; exit 1; }
grep -q "resultado:       OK" "$RESTORE_LOG_DIR/restore-latest.txt" || { echo "FALHOU: relatório sem resultado OK"; exit 1; }
grep -qE "timestamp \(UTC\): [0-9]{4}-" "$RESTORE_LOG_DIR/restore-latest.txt" || { echo "FALHOU: relatório sem timestamp"; exit 1; }
grep -q "divergencias=0" "$RESTORE_LOG_DIR/restore-latest.txt" || { echo "FALHOU: relatório sem divergencias=0"; exit 1; }
echo "LOG_E_RELATORIO_OK"

echo "== 3) teste negativo: dump corrompido =="
set +e
NEG_OUT="$("$RESTORE_SCRIPT" --backup-dir "$RUN1" --skip-assets --negative 2>&1)"
NEG_RC=$?
set -e
if [ $NEG_RC -ne 0 ]; then
  echo "FALHOU: teste negativo deveria sair com exit 0 (NEGATIVE_TEST_OK), rc=$NEG_RC"; echo "$NEG_OUT" | tail -5; exit 1
fi
echo "$NEG_OUT" | grep -q "NEGATIVE_TEST_OK" || { echo "FALHOU: saída sem NEGATIVE_TEST_OK"; exit 1; }
echo "NEGATIVE_EXIT_OK"
grep -q "teste-negativo OK: backup corrompido detectado" "$RESTORE_LOG_DIR/restore.log" \
  || { echo "FALHOU: log sem registro do teste negativo OK"; exit 1; }
echo "NEGATIVE_DETECTADO_OK"

echo "== 4) negativo adicional: manifest interno adulterado (sha256 errado) =="
W2="$(mktemp -d)"
cp -a "$RUN1" "$W2/backup-adulterado"
# adultera o sha256 do primeiro arquivo interno no manifest (mantém o formato)
# (regex {64} não é portável entre awks — usa split/rebuild)
awk 'NR==2 {split($0, a, "  "); a[1]="deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"; out=a[1]; for(i=2;i<=length(a);i++) out=out"  "a[i]; print out; next} {print}' \
  "$W2/backup-adulterado/assets-manifest-inner.txt" > "$W2/m.tmp" && mv "$W2/m.tmp" "$W2/backup-adulterado/assets-manifest-inner.txt"
set +e
ADU_OUT="$("$RESTORE_SCRIPT" --backup-dir "$W2/backup-adulterado" --skip-db 2>&1)"
ADU_RC=$?
set -e
if [ $ADU_RC -eq 0 ]; then
  echo "FALHOU: manifest interno adulterado deveria falhar"; exit 1
fi
echo "$ADU_OUT" | grep -q "divergente (sha256)" || { echo "FALHOU: sem diagnóstico de sha256 divergente"; exit 1; }
echo "MANIFEST_ADULTERADO_FAIL_OK"
rm -rf "$W2"

echo "== 5) negativo: dump vazio (header gzip de 20B) detectado =="
# Herança 14/12: dump de 20B (gzip de header vazio) não pode passar como
# backup válido — healthcheck por conteúdo e o próprio restore devem
# rejeitar. Aqui: cópia sintética do backup com dump de 20B.
W3="$(mktemp -d)"
mkdir -p "$W3/marketingglobal-vazio"
D20="$W3/marketingglobal-vazio/db-projeto_teste-20261215-000000.sql.gz"
printf 'x%.0s' {1..20} > "$D20"
printf '{\n  "dumpArquivo": "db-projeto_teste-20261215-000000.sql.gz",\n  "dumpBytes": 20\n}\n' \
  > "$W3/marketingglobal-vazio/metadados.json"
set +e
VAZ_OUT="$("$RESTORE_SCRIPT" --backup-dir "$W3/marketingglobal-vazio" --skip-assets 2>&1)"
VAZ_RC=$?
set -e
if [ $VAZ_RC -eq 0 ]; then
  echo "FALHOU: restore deveria reprovar dump de 20B (exit != 0)"; echo "$VAZ_OUT" | tail -5; exit 1
fi
echo "$VAZ_OUT" | grep -qE "corrompido|vazio|dump" \
  || { echo "FALHOU: sem diagnóstico claro de dump vazio/corrompido"; exit 1; }
echo "DUMP_VAZIO_REPROVADO_PELO_RESTORE_OK"
rm -rf "$W3"

echo "SMOKE_RESTORE_OK"
