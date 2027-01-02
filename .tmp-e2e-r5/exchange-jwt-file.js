// Troca IA_LOCAL_TOKEN -> JWT curto e faz GET plan-review-config — roda DENTRO do container green API (node). Não imprime segredo nem JWT. Roda via stdin: cat arquivo | docker exec -i biblioteca-green-api-1 node --input-type=commonjs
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
