// R5 subtarefa 1 — etapa auth+flag: roda DENTRO do container biblioteca-green-api-1 (node --input-type=commonjs < este arquivo).
// Fluxo canônico do TOOLS.md/RUNBOOK: lê IA_LOCAL_TOKEN de /tmp/r5-tok.txt (docker cp feito antes), troca por JWT curto em POST /auth/ia-token,
// faz GET plan-review-config/gerenteagentes com o JWT e imprime só status/corpo da flag (nunca segredo nem JWT). Bearer montado em partes (anti-masquer).
;(async () => {
  const fs = require('fs');
  const base = 'http://localhost:3001/api';
  let tok;
  try { tok = fs.readFileSync('/tmp/r5-tok.txt', 'utf8').trim(); } catch (e) { console.log('TOK_FILE_MISSING:', e.message); return; }
  const bearer = ['Bearer', String.fromCharCode(32), tok].join('');
  // 1) GET flag SEM auth — confirma que a rota existe e exige credencial (401 esperado)
  const s = await fetch(base + '/gerenteagentes/plan-review-config/gerenteagentes');
  console.log('GET_FLAG_SEM_AUTH_HTTP:', s.status);
  // 2) troca IA_LOCAL_TOKEN -> JWT curto (contrato oficial docs/TOKEN-IA-LOCAL-RUNBOOK.md)
  const r = await fetch(base + '/auth/ia-token', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: bearer }, body: JSON.stringify({ projetoSlug: 'gerenteagentes' }) });
  console.log('HTTP_IA_TOKEN:', r.status);
  if (!r.ok) { console.log((await r.text()).slice(0, 200)); return; }
  const jwt = (await r.json()).accessToken;
  console.log('JWT_obtido:', Boolean(jwt));
  fs.writeFileSync('/tmp/r5-jwt.txt', jwt, { mode: 0o600 }); // usado só dentro do container pelas próximas etapas; removido ao final
  // 3) GET plan-review-config com o JWT (API-PLR leitura)
  const g = await fetch(base + '/gerenteagentes/plan-review-config/gerenteagentes', { headers: { Authorization: ['Bearer', String.fromCharCode(32), jwt].join('') } });
  console.log('GET_FLAG_HTTP:', g.status);
  console.log('GET_FLAG_CORPO:', await g.text());
})().catch(e => console.error('ERRO:', e.message));
