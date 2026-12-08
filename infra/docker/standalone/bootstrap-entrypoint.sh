#!/bin/sh
# ============================================================================
# Entrypoint do serviço `bootstrap` da stack STANDALONE do Marketing Global.
#
# One-shot: espera o MySQL aceitar conexões, aplica core + projeto
# marketingglobal (idempotente) e grava /data/standalone/ids.env. A API e o
# serviço de backup dependem da CONCLUSÃO bem-sucedida deste serviço
# (`depends_on.condition: service_completed_successfully`).
#
# Roda com a imagem da API (WORKDIR /app, node_modules completo), então o
# script TypeScript é executado com o tsx local — sem download em runtime.
# ============================================================================
set -eu

STATE_DIR="${STANDALONE_STATE_DIR:-/data/standalone}"
mkdir -p "$STATE_DIR"

MAX_ATTEMPTS="${BOOTSTRAP_DB_MAX_ATTEMPTS:-60}"
SLEEP_SECONDS="${BOOTSTRAP_DB_RETRY_SLEEP_SECONDS:-3}"

attempt=1
until node -e '
  const mysql = require("mysql2/promise");
  mysql.createConnection({
    host: process.env.MYSQL_HOST || "mysql",
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE || "core",
  }).then((c) => c.end()).then(() => process.exit(0)).catch(() => process.exit(1));
'; do
  if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
    echo "[standalone-bootstrap] MySQL indisponível após $MAX_ATTEMPTS tentativas" >&2
    exit 1
  fi
  echo "[standalone-bootstrap] aguardando MySQL (tentativa $attempt/$MAX_ATTEMPTS)..." >&2
  sleep "$SLEEP_SECONDS"
  attempt=$((attempt + 1))
done

exec npx --no-install tsx infra/docker/standalone/bootstrap-marketingglobal.ts
