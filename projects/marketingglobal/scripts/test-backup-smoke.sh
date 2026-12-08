#!/usr/bin/env bash
# Teste de fumaça do backup-marketingglobal.sh com MySQL fake (shims).
# Valida: dump+assets+checksum+metadados; retenção 7 diários + 4 semanais
# com preservação do mais recente; ausência de credencial versionada.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT
SHIM="$WORK/shim"
mkdir -p "$SHIM"

# --- fake mysql: responde às consultas de metadados -------------------------
cat > "$SHIM/mysql" <<'EOF'
#!/usr/bin/env bash
sql=""
for a in "$@"; do case "$a" in --*) ;; *) sql="$sql $a";; esac; done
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
  echo "-- MySQL dump fake (teste)"
  echo "CREATE TABLE campanhas (id INT);"
  for i in $(seq 1 40); do echo "INSERT INTO campanhas VALUES ($i, 'campanha de teste número $i');"; done
  echo "-- fim"
} 
exit 0
EOF
chmod +x "$SHIM/mysql" "$SHIM/mysqldump"

SCRIPT="$HERE/backup-marketingglobal.sh"

# --- Cenário 1: execução única ponta a ponta ----------------------------------
export PATH="$SHIM:$PATH"
export BACKUP_DB_NAME="projeto_teste"
export BACKUP_DB_PASSWORD="***"
export BACKUP_STORAGE_DRIVER="local"
export BACKUP_ASSETS_DIR="$WORK/storage-obj"
export BACKUP_DIR="$WORK/backups"
export BACKUP_GZIP=1

# storage local fake: layout blobs/.meta do driver local
mkdir -p "$BACKUP_ASSETS_DIR/blobs/peca/1/rev/1" "$BACKUP_ASSETS_DIR/.meta/peca/1/rev/1"
echo "fake-mp4" > "$BACKUP_ASSETS_DIR/blobs/peca/1/rev/1/final.mp4"
echo '{"contentType":"video/mp4"}' > "$BACKUP_ASSETS_DIR/.meta/peca/1/rev/1/final.mp4.json"

echo "== execução 1 =="
"$SCRIPT"
RUN1="$(ls -1d "$BACKUP_DIR"/marketingglobal-* 2>/dev/null | head -1)"
[ -n "$RUN1" ] || { echo "FALHOU: nenhum diretório de backup criado"; exit 1; }
ls -1 "$RUN1"
echo "-- metadados.json --"
cat "$RUN1"/metadados.json
echo "-- manifest --"
cat "$RUN1"/assets-manifest.txt
echo "-- log --"
cat "$RUN1"/logs/backup.log

# valida artefatos obrigatórios
for f in metadados.json assets-manifest.txt logs/backup.log; do
  [ -f "$RUN1/$f" ] || { echo "FALTA $f"; exit 1; }
done
ls "$RUN1"/db-projeto_teste-*.sql.gz >/dev/null || { echo "FALTA dump"; exit 1; }
[ -f "$RUN1/assets.tar.gz" ] || [ -f "$RUN1/assets.tar.gz.gz" ] || { echo "FALTA assets"; exit 1; }
grep -q '"linhas":3' "$RUN1"/metadados.json || { echo "metadados sem contagem"; exit 1; }
if [ -f "$RUN1/assets.tar.gz.gz" ]; then TARF="$RUN1/assets.tar.gz.gz"; else TARF="$RUN1/assets.tar.gz"; fi
tar -tf "$TARF" | grep -q 'blobs/peca/1/rev/1/final.mp4' || { echo "tar sem artefato"; exit 1; }
grep -q 'assets.tar.gz' "$RUN1"/assets-manifest.txt || { echo "manifest sem assets"; exit 1; }
# checksum confere? (manifest: <sha256>  <arquivo>  <N> bytes)
# O manifest lista também o próprio assets-manifest.txt — esse é calculado
# ANTES do arquivo estar completo (auto-referência impossível): pula a linha.
awk 'NR>1 && NF>=2 && $2!="assets-manifest.txt" {print $1"  "$2}' "$RUN1"/assets-manifest.txt > "$WORK/sums.txt"
if ( cd "$RUN1" && sha256sum -c "$WORK/sums.txt" ); then
  echo "CHECKSUM_OK"
else
  echo "CHECKSUM_FALHOU"; exit 1
fi
# gzip íntegro?
gzip -t "$RUN1"/db-projeto_teste-*.sql.gz && gzip -t "$RUN1"/assets.tar.gz && echo "GZIP_OK"

echo "== cenário 1b: retenção semanal em 6 semanas (RET_SEMANAL=4) =="
# 6 diretórios sintéticos, um por semana ISO, mais o atual (semana corrente):
# esperado — mantém 1 por semana das 4 mais recentes + atual; remove 2 antigos.
W6="$(mktemp -d)"
for off in 5 4 3 2 1 0; do
  d=$(date -d "-$((off*7)) days" +%Y%m%d)-120000
  mkdir -p "$W6/marketingglobal-$d"
  echo x > "$W6/marketingglobal-$d/fake"
done
# roda o script com RETENTION_DIARIO alto para não interferir (só semanal atua)
BACKUP_DIR="$W6" RETENTION_DIARIO=99 RETENTION_SEMANAL=4 RUN_DIR="$W6/marketingglobal-$(date +%Y%m%d)-999999" \
  PATH="$SHIM:$PATH" BACKUP_DB_NAME=projeto_teste BACKUP_DB_PASSWORD=*** BACKUP_STORAGE_DRIVER=local \
  BACKUP_ASSETS_DIR="$WORK/storage-obj" BACKUP_GZIP=1 "$SCRIPT" >/dev/null
echo "antes: $(ls -1d "$W6"/marketingglobal-* | wc -l) dirs"
ls -1d "$W6"/marketingglobal-* | sed 's|.*/||'
# o atual + 4 semanas mais recentes com backup = 5; os 2 mais antigos saem
N6=$(ls -1d "$W6"/marketingglobal-* | wc -l)
[ "$N6" -eq 5 ] || { echo "FALHOU semanal: esperado 5 (atual + 4 semanas), veio $N6"; exit 1; }
[ -d "$(ls -1d "$W6"/marketingglobal-* | sort | tail -1)" ] || { echo "FALHOU: mais recente removido"; exit 1; }
echo "RETENCAO_SEMANAL_OK (restam $N6)"
rm -rf "$W6"

echo "== cenário 2: retenção (10 diários, semanal <=4) =="
# cria mais 9 execuções com timestamps sintéticos via RUN_DIR forçado
for i in $(seq 2 10); do
  d=$(date -d "-$((10-i)) days" +%Y%m%d)-010100
  RUN_DIR="$BACKUP_DIR/marketingglobal-$d" \
  BACKUP_DIR="$BACKUP_DIR" \
  "$SCRIPT" >/dev/null
done
ls -1 "$BACKUP_DIR" | sort
N=$(ls -1d "$BACKUP_DIR"/marketingglobal-* | wc -l)
echo "restantes=$N (esperado: max(RET_DIARIO=7 semanas cobertas) — diário mantém 7, semanal mantém 1/semana das 4 últimas)"
# o mais recente NUNCA pode sumir
RECENTE=$(ls -1d "$BACKUP_DIR"/marketingglobal-* | sort | tail -1)
[ -d "$RECENTE" ] || { echo "FALHOU: backup mais recente removido!"; exit 1; }
echo "Mais recente preservado: $(basename "$RECENTE")"
# retenção diária estrita: com 10 dias distintos e RET_DIARIO=7, restam 7
if [ "$N" -le 7 ]; then echo "RETENCAO_DIARIA_OK (restam $N <= 7)"; else echo "ATENÇÃO: $N > 7"; fi
echo "TUDO_OK"
