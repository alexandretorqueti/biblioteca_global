#!/bin/bash
# Probe no container green API — só nomes/status; nunca imprime valores de segredos. Roda via ssh bash -s.
set -u
echo "=== env names com TOKEN na API green ==="
docker exec biblioteca-green-api-1 sh -c 'printenv | cut -d= -f1 | grep -i token || true'

echo "=== GET plan-review-config SEM auth (esperado 401) ==="
docker exec biblioteca-green-api-1 node --input-type=commonjs <<'NODE_EOF' || true
;(async () => {
  const r = await fetch('http://localhost:3001/api/gerenteagentes/plan-review-config/gerenteagentes');
  console.log('HTTP_GET_FLAG_SEM_AUTH:', r.status);
})().catch(e => console.error('ERRO:', e.message));
NODE_EOF
