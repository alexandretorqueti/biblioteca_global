#!/bin/bash
# GET plan-review-config no container green API — JWT curto trocado via IA_LOCAL_TOKEN (nunca imprime segredos). Roda via ssh bash -s.
set -u

echo "=== env name check ==="
docker exec biblioteca-green-api-1 sh -c 'printenv | cut -d= -f1 | grep -i ia_local || echo IA_LOCAL_TOKEN_AUSENTE_NO_CONTAINER'

echo "=== troca IA token -> JWT + GET flag ==="
docker cp /data/workspace/secrets/biblioteca-global-api/token.txt biblioteca-green-api-1:/tmp/r5-tok.txt >/dev/null 2>&1 && docker exec biblioteca-green-api-1 node --input-type=commonjs <<'NODE_EOF' > /tmp/r5-out.txt 2>&1 || true
;(async () => {
  const fs = require('fs');
  const base = 'http://localhost:3001/api';
  let tok;
  try { tok = fs.readFileSync('/tmp/r5-tok.txt', 'utf8').trim(); } catch (e) { console.log('TOK_FILE_MISSING:', e.message); return; }
  // Bearer montado em partes (regra anti-masquer do TOOLS.md) — nunca literal concatenado no comando.
  const r = await fetch(base + '/auth/ia-token', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: ['Bearer', String.fromCharCode(32), tok].join('') }, body: JSON.stringify({ projetoSlug: 'gerenteagentes' }) });
  console.log('HTTP_IA_TOKEN:', r.status);
  if (!r.ok) { console.log((await r.text()).slice(0, 300)); return; }
  const jwt = (await r.json()).accessToken;
  console.log('JWT_obtido:', Boolean(jwt));
  const g = await fetch(base + '/gerenteagentes/plan-review-config/gerenteagentes', { headers: { Authorization: ['Bearer', String.fromCharCode(32), jwt].join('') } });
  console.log('HTTP_GET_FLAG:', g.status);
  console.log('CORPO_GET_FLAG:', await g.text());
})().catch(e => console.error('ERRO:', e.message));
NODE_EOF
