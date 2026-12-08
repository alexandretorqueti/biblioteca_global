#!/bin/sh
# ============================================================================
# Entrypoint do serviço `backup` na stack STANDALONE do Marketing Global.
#
# A imagem (projects/marketingglobal/scripts/Dockerfile.backup) já possui o
# CMD com o agendador diário (backup → restore-validação → descarte do
# scratch). Este wrapper apenas resolve o database do projeto a partir do
# estado gravado pelo `bootstrap` e delega ao CMD da imagem:
#   BACKUP_DB_NAME (script) ← ids.env (MARKETINGGLOBAL_DATABASE)
#
# Assim o compose sobe de checkout limpo sem exigir que o operador descubra
# o id `projeto_<id>` antes do primeiro boot. Se BACKUP_DB_NAME já vier do
# .env, ele tem precedência.
# ============================================================================
set -eu

STATE_FILE="${STANDALONE_STATE_FILE:-/data/standalone/ids.env}"
if [ -f "$STATE_FILE" ]; then
  set -a
  . "$STATE_FILE"
  set +a
fi

if [ -z "${BACKUP_DB_NAME:-}" ] && [ -n "${MARKETINGGLOBAL_DATABASE:-}" ]; then
  BACKUP_DB_NAME="$MARKETINGGLOBAL_DATABASE"
  export BACKUP_DB_NAME
fi

if [ -z "${BACKUP_DB_NAME:-}" ]; then
  echo "[standalone-backup] BACKUP_DB_NAME ausente — rode o serviço bootstrap" >&2
  exit 1
fi

# O restore de validação cria/descarta <db>_RESTORE_TEST (privilégio global).
# Default: root com a senha do MySQL; sobrescreva com BACKUP_DB_USER/PASSWORD
# se houver um usuário de backup dedicado com os mesmos privilégios.
if [ -z "${BACKUP_DB_USER:-}" ]; then
  BACKUP_DB_USER="root"
  export BACKUP_DB_USER
fi
if [ -z "${BACKUP_DB_PASSWORD:-}" ]; then
  BACKUP_DB_PASSWORD="${MYSQL_ROOT_PASSWORD:-}"
  export BACKUP_DB_PASSWORD
fi

if [ -z "${BACKUP_DB_PASSWORD:-}" ]; then
  echo "[standalone-backup] BACKUP_DB_PASSWORD/MYSQL_ROOT_PASSWORD ausentes" >&2
  exit 1
fi

exec "$@"
