#!/bin/bash
# q.sh — SELECT-only: SQL por stdin, roda mysql dentro do container biblioteca-global-mysql no schema alvo.
# Uso: ./q.sh "<SQL>"   ou   echo "SQL" | ./q.sh -     (recusa SQL que não comece com SELECT/WITH/SHOW)
set -euo pipefail
if [ "${1:-}" = "-" ]; then Q="$(cat)"; else Q="${1:?uso: q.sh \"SELECT ...\"}"; fi
case "$Q" in
  SELECT*|select*|WITH*|with*|SHOW*) ;;
  *) echo "REFUSADO_SQL_NAO_LEITURA"; exit 2;;
esac
printf '%s' "$Q" > /tmp/r5-q.sql.b64.in.raw.$$ 
B64=$(base64 -w0 < /tmp/r5-q.sql.b64.in.raw.$$; rm -f /tmp/r5-q.sql.b64.in.raw.$$)
ssh -F /dev/null -o BatchMode=yes -i /root/.ssh/id_ed25519 alexandre@host.docker.internal \
  "echo $B64 | base64 -d > /tmp/r5-q.sql && docker exec -i biblioteca-global-mysql sh -c 'mysql -ubiblioteca -p\"\$MYSQL_PASSWORD\" --table projeto_640' < /tmp/r5-q.sql; rm -f /tmp/r5-q.sql"
