#!/usr/bin/env bash
# wait_http / wait_http_200 — extraídos do padrão de scripts/deploy-blue-green.sh
# para reuso por outros fluxos do host (GF17: ambiente-teste.sh). O script de
# deploy mantém as próprias cópias intactas (nenhuma mudança de comportamento);
# esta lib é o ponto canônico para novos consumidores.
#
# Sem I/O além de curl/sleep. Prefixo de log configurável via WAIT_LOG_PREFIX.
#
# Uso:
#   WAIT_LOG_PREFIX="[meu-script]"
#   . "$(dirname "$0")/lib/http-wait.sh"
#   wait_http      "http://127.0.0.1:3001/api/auth/me" 40 "api"      # qualquer HTTP ≠ 000
#   wait_http_200  "http://127.0.0.1:5174/health"       30 "front"   # exige 200

WAIT_LOG_PREFIX="${WAIT_LOG_PREFIX:-[http-wait]}"

wait_http() {
  # $1 = URL, $2 = tentativas, $3 = rótulo. Qualquer resposta HTTP (código ≠ 000) vale.
  local url="$1" tries="$2" label="$3" i code
  for i in $(seq 1 "$tries"); do
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "$url" 2>/dev/null || true)
    if [ "$code" != "000" ] && [ -n "$code" ]; then
      echo "${WAIT_LOG_PREFIX} $label OK (HTTP $code)"
      return 0
    fi
    sleep 3
  done
  echo "${WAIT_LOG_PREFIX} $label não respondeu após $tries tentativas" >&2
  return 1
}

wait_http_200() {
  # $1 = URL, $2 = tentativas, $3 = rótulo; restantes = args extras do curl
  # (ex. -H "Host: ..."). Diferente do wait_http genérico: exige HTTP 200.
  local url="$1" tries="$2" label="$3"
  shift 3
  local i code=""
  for i in $(seq 1 "$tries"); do
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "$@" "$url" 2>/dev/null || true)
    if [ "$code" = "200" ]; then
      echo "${WAIT_LOG_PREFIX} $label OK (HTTP $code)"
      return 0
    fi
    sleep 2
  done
  echo "${WAIT_LOG_PREFIX} $label não respondeu 200 (último HTTP ${code:-000})" >&2
  return 1
}
