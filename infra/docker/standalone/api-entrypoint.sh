#!/bin/sh
# ============================================================================
# Entrypoint da API na stack STANDALONE do Marketing Global.
#
# Diferente do entrypoint de desenvolvimento (apps/api/docker-entrypoint.sh),
# NÃO exige o estado de dev do monorepo: sem bind-mount do repositório, sem
# migrations do gerenteagentes e sem motor-v3 embutido. Faz somente o que a
# stack precisa:
#   1. resolve o database do Marketing Global gravado pelo `bootstrap`;
#   2. aplica as migrations pendentes do core (retry — MySQL pode reiniciar);
#   3. aplica as migrations pendentes do projeto marketingglobal;
#   4. executa a API a partir da imagem (/app).
# ============================================================================
set -eu

STATE_FILE="${STANDALONE_STATE_FILE:-/data/standalone/ids.env}"
if [ -f "$STATE_FILE" ]; then
  set -a
  . "$STATE_FILE"
  set +a
fi

cd /app

MAX_ATTEMPTS="${API_MIGRATE_MAX_ATTEMPTS:-30}"
SLEEP_SECONDS="${API_MIGRATE_RETRY_SLEEP_SECONDS:-2}"

rodar_migration() {
  comando="$1"
  attempt=1
  until npm run "$comando"; do
    if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
      echo "[standalone-api] $comando falhou após $MAX_ATTEMPTS tentativas" >&2
      exit 1
    fi
    echo "[standalone-api] $comando falhou (tentativa $attempt/$MAX_ATTEMPTS); nova tentativa em ${SLEEP_SECONDS}s" >&2
    sleep "$SLEEP_SECONDS"
    attempt=$((attempt + 1))
  done
}

rodar_migration db:migrate

if [ -n "${MARKETINGGLOBAL_DATABASE:-}" ]; then
  rodar_migration db:migrate:marketingglobal
else
  echo "[standalone-api] MARKETINGGLOBAL_DATABASE ausente — rode o serviço bootstrap" >&2
  exit 1
fi

cd /app/apps/api
exec node -r @swc-node/register src/main.ts
