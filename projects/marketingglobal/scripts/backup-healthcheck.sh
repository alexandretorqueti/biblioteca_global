#!/usr/bin/env bash
# ============================================================================
# backup-healthcheck.sh — healthcheck do serviço `backup` do Marketing
# Global, baseado em CONTEÚDO do último ciclo (não em simples presença).
#
# Herança 14/12 (bug): o healthcheck antigo do docker-compose.yml era cego —
# `test -n "$(ls -A /data/backups-marketingglobal)"` aprovava mesmo com dump
# de 20B (vazio), porque o teste só olhava se o diretório tinha QUALQUER
# arquivo. Este script reprova quando o ciclo mais recente não produziu um
# backup válido com restore-reportado RESTORE_OK.
#
# Critérios (TODOS obrigatórios para saída 0):
#   1. existe ao menos 1 diretório marketingglobal-<ts> em $BACKUP_DIR;
#   2. metadados.json do mais recente NÃO é marca de falha (dumpFalho!=true);
#   3. dump .sql[.gz] do mais recente: presente, >= $BACKUP_MIN_DUMP_BYTES
#      bytes e gzip íntegro (quando .gz) — dump de 20B é reprovado;
#   4. dump não está mais velho que $MAX_DUMP_AGE_SECONDS (default 72h —
#      ciclo diário de 24h + folga de 3 ciclos);
#   5. restore-latest.txt contém marker RESTORE_OK, NÃO é mais velho que o
#      dump do ciclo mais recente (prova que o ciclo
#      backup→restore-scratch→descarte concluiu) e não estourou
#      $MAX_REPORT_AGE_SECONDS (default 48h).
#
# Variáveis de ambiente:
#   BACKUP_DIR              (default /data/backups-marketingglobal)
#   RESTORE_LOG_DIR         (default ${BACKUP_DIR}/logs)
#   RESTORE_REPORT_FILE     (default ${RESTORE_LOG_DIR}/restore-latest.txt)
#   BACKUP_MIN_DUMP_BYTES   (default 512)
#   MAX_DUMP_AGE_SECONDS    (default 259200 = 72h)
#   MAX_REPORT_AGE_SECONDS  (default 172800 = 48h)
#
# Uso: bash projects/marketingglobal/scripts/backup-healthcheck.sh
# Saída: 0 + BACKUP_HEALTHCHECK_OK | ≠0 + BACKUP_HEALTHCHECK_FAIL: <motivo>
# ============================================================================
set -u

BACKUP_DIR="${BACKUP_DIR:-/data/backups-marketingglobal}"
RESTORE_LOG_DIR="${RESTORE_LOG_DIR:-${BACKUP_DIR}/logs}"
RESTORE_REPORT_FILE="${RESTORE_REPORT_FILE:-${RESTORE_LOG_DIR}/restore-latest.txt}"
BACKUP_MIN_DUMP_BYTES="${BACKUP_MIN_DUMP_BYTES:-512}"
MAX_DUMP_AGE_SECONDS="${MAX_DUMP_AGE_SECONDS:-259200}"
MAX_REPORT_AGE_SECONDS="${MAX_REPORT_AGE_SECONDS:-172800}"

fail() { echo "BACKUP_HEALTHCHECK_FAIL: $*" >&2; exit 1; }

# 1) Backup mais recente existe.
LATEST="$(ls -1d "${BACKUP_DIR}"/marketingglobal-* 2>/dev/null | sort | tail -1)"
[ -n "$LATEST" ] && [ -d "$LATEST" ] || fail "nenhum backup encontrado em ${BACKUP_DIR}"

# 2) metadados.json presente e sem marca de falha.
META="${LATEST}/metadados.json"
[ -f "$META" ] || fail "metadados.json ausente em ${LATEST}"
if grep -q '"dumpFalho"[[:space:]]*:[[:space:]]*true' "$META"; then
  fail "backup mais recente marcado como FALHO ($(basename "$LATEST"))"
fi

# 3) Dump: presente, tamanho mínimo e integridade gzip.
DUMP="$(sed -nE 's/.*"dumpArquivo"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/p' "$META" | head -1)"
[ -n "$DUMP" ] || fail "metadados.json sem dumpArquivo"
[ -f "${LATEST}/${DUMP}" ] || fail "dump ausente: ${DUMP}"
BYTES="$(stat -c%s "${LATEST}/${DUMP}" 2>/dev/null || echo 0)"
[ "$BYTES" -ge "$BACKUP_MIN_DUMP_BYTES" ] \
  || fail "dump vazio/corrompido: ${BYTES} bytes < minimo ${BACKUP_MIN_DUMP_BYTES} (${DUMP})"
case "$DUMP" in
  *.gz) gzip -t "${LATEST}/${DUMP}" 2>/dev/null || fail "dump corrompido (gzip -t falhou): ${DUMP}" ;;
esac

# 4) Frescor do dump (ciclo diário + folga).
NOW="$(date +%s)"
DUMP_MTIME="$(stat -c%Y "${LATEST}/${DUMP}" 2>/dev/null || echo 0)"
DUMP_AGE=$(( NOW - DUMP_MTIME ))
[ "$DUMP_AGE" -le "$MAX_DUMP_AGE_SECONDS" ] \
  || fail "dump velho demais: ${DUMP_AGE}s > ${MAX_DUMP_AGE_SECONDS}s (${DUMP})"

# 5) Relatório de restore: RESTORE_OK, mais novo que o último dump e fresco.
[ -f "$RESTORE_REPORT_FILE" ] \
  || fail "restore-latest.txt ausente em ${RESTORE_LOG_DIR} (ciclo backup->restore nao concluiu)"
grep -q "RESTORE_OK" "$RESTORE_REPORT_FILE" \
  || fail "restore-latest.txt sem marker RESTORE_OK (ultima validacao de restore nao passou)"
REP_MTIME="$(stat -c%Y "$RESTORE_REPORT_FILE" 2>/dev/null || echo 0)"
REP_AGE=$(( NOW - REP_MTIME ))
[ "$REP_AGE" -le "$MAX_REPORT_AGE_SECONDS" ] \
  || fail "relatorio de restore velho demais: ${REP_AGE}s > ${MAX_REPORT_AGE_SECONDS}s"
[ "$REP_MTIME" -ge $(( DUMP_MTIME - 5 )) ] \
  || fail "restore-latest.txt mais antigo que o ultimo backup — ciclo backup->restore nao rodou apos o dump mais recente"

echo "BACKUP_HEALTHCHECK_OK latest=$(basename "$LATEST") dump_bytes=${BYTES}"
exit 0
