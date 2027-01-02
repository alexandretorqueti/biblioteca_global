#!/bin/bash
# Compara MD5 (primeiros 8 hex) do token de ingest entre containers e arquivo local — sem imprimir o valor.
G=$(docker exec biblioteca-green-api-1 printenv MOTOR_TASK_INGEST_TOKEN)
B=$(docker exec biblioteca-blue-api-1 printenv MOTOR_TASK_INGEST_TOKEN 2>/dev/null || true)
F=$(cat /data/workspace/secrets/motor/ingest.token)
echo "GREEN_MD5=$(printf '%s' "$G" | md5sum | cut -c1-8)"
echo "BLUE_MD5=$(printf '%s' "$B" | md5sum | cut -c1-8)"
echo "FILE_MD5=$(printf '%s' "${F%"${F##*[!$'\n']}"}" | tr -d '\n\r ' | md5sum | cut -c1-8)"
